/**
 * Replace Kairali Jewellers (KAIRALIADIVAD) scheme books with one 11-month
 * flexible gold plan and the passbooks in the migration workbook.
 *
 * Clears customers, enrolments, payments, notifications, and related customer
 * records. Keeps staff, the branch, branding, gold rates, and integrations.
 *
 * Dry run (default):
 *   node --env-file=.env scripts/import-kairali-adivad-passbooks.js
 * Apply:
 *   node --env-file=.env scripts/import-kairali-adivad-passbooks.js --apply --confirm KAIRALIADIVAD
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import ExcelJS from "exceljs";
import mongoose from "mongoose";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import {
  AuditActorType,
  CustomerStatus,
  DevicePrincipalType,
  FlexiblePhase,
  LedgerEntryType,
  SchemePlanStatus,
  SchemeStatus,
} from "../src/constants/enums.js";
import { monthKey, today } from "../src/lib/date.js";
import { buildCalendarMonthCycles } from "../src/lib/calendar-cycle.js";
import { createId } from "../src/lib/ids.js";
import { validateCompletePlan } from "../src/lib/plan-merge.js";
import {
  Alert,
  CashAdjustment,
  CashHandover,
  CashStaffCustody,
  Counter,
  Customer,
  DeviceRegistration,
  EcommerceCart,
  EcommerceCustomerAddress,
  EcommerceOrder,
  EcommercePriceQuote,
  EnrolmentOperation,
  Grievance,
  LedgerEntry,
  Message,
  OutboxEvent,
  Payment,
  PaymentIntent,
  PaymentLink,
  PaymentRefund,
  PushBroadcast,
  PushDeviceDelivery,
  Redemption,
  ReminderDailyQuota,
  Scheme,
  SchemePlan,
  Session,
  SettlementItem,
  SettlementMismatch,
  SettlementRun,
  StaffNotification,
  Tenant,
  User,
} from "../src/models/index.js";
import { buildKairaliAdivadFlexGoldPlan } from "./lib/kairali-adivad-flex-gold-plan.js";

const CODE = "KAIRALIADIVAD";
const WORKBOOK = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../SwarnaGrow_Scheme_Migration_Intake_KAIRALI.xlsx",
);
const CLOSURE_MARKER_PAISE = 100;
const APPLY = process.argv.includes("--apply");
const CONFIRM = process.argv.includes("--confirm")
  ? process.argv[process.argv.indexOf("--confirm") + 1]
  : "";

function cellText(value) {
  if (value == null) return "";
  if (value instanceof Date) {
    const y = value.getUTCFullYear();
    const m = String(value.getUTCMonth() + 1).padStart(2, "0");
    const d = String(value.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  if (typeof value === "object") {
    if (value.text) return String(value.text);
    if (value.result != null) return cellText(value.result);
    if (Array.isArray(value.richText)) return value.richText.map((part) => part.text).join("");
  }
  return String(value);
}

function asYmd(value) {
  const text = cellText(value).trim();
  const iso = text.match(/^(\d{4}-\d{2}-\d{2})/);
  return iso ? iso[1] : "";
}

function gramsToMg(value) {
  const text = cellText(value).trim();
  if (!text) return 0;
  const n = Number(text);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(Number(n.toFixed(3)) * 1000);
}

function mobile10(value) {
  const digits = cellText(value).replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) return digits.slice(2);
  if (digits.length === 10) return digits;
  return "";
}

async function readPassbooks() {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(WORKBOOK);
  const sheet = wb.getWorksheet("Schemes");
  if (!sheet) throw new Error("Workbook is missing the Schemes sheet.");
  const headers = [];
  sheet.getRow(1).eachCell({ includeEmpty: false }, (cell, index) => {
    headers[index] = cellText(cell.value).trim();
  });
  const col = (name) => headers.indexOf(name);

  const rows = [];
  for (let r = 2; r <= sheet.rowCount; r += 1) {
    const row = sheet.getRow(r);
    const name = cellText(row.getCell(col("customer_name")).value).trim();
    if (!name || /sample/i.test(name)) continue;
    const ref = cellText(row.getCell(col("client_scheme_ref")).value).trim();
    const startDate = asYmd(row.getCell(col("scheme_start_date")).value);
    const weightMg = gramsToMg(row.getCell(col("accumulated_gold_grams")).value);
    const address = cellText(row.getCell(col("address")).value).trim();
    const notes = cellText(row.getCell(col("client_notes")).value).trim();
    if (!ref) throw new Error(`Row ${r} (${name}) has no passbook number.`);
    if (!startDate) throw new Error(`Row ${r} (${name}) has no start date.`);
    if (!weightMg) throw new Error(`Row ${r} (${name}) has no gold weight.`);
    rows.push({
      name,
      mobile: mobile10(row.getCell(col("mobile_10_digit")).value),
      address,
      notes,
      ref,
      startDate,
      weightMg,
    });
  }

  const mobileCounts = new Map();
  for (const row of rows) {
    if (!row.mobile) continue;
    mobileCounts.set(row.mobile, (mobileCounts.get(row.mobile) ?? 0) + 1);
  }
  for (const row of rows) {
    const unique = row.mobile && mobileCounts.get(row.mobile) === 1;
    row.canLogin = Boolean(unique);
    if (unique) {
      row.loginMobile = `+91${row.mobile}`;
    } else {
      row.loginMobile = `passbook:${row.ref}`;
      const extra = row.mobile
        ? `Passbook mobile ${row.mobile} is shared, so this passbook cannot be used to log in.`
        : "No mobile on the passbook.";
      row.address = [row.address, row.notes, extra].filter(Boolean).join(" — ");
    }
    if (unique && row.notes) {
      row.address = [row.address, row.notes].filter(Boolean).join(" — ");
    }
  }

  const enrolmentNumbers = rows.map((row) => `ENR-${row.ref.padStart(7, "0")}`);
  if (new Set(enrolmentNumbers).size !== enrolmentNumbers.length) {
    throw new Error("Passbook numbers are not unique.");
  }
  const logins = rows.map((row) => row.loginMobile);
  if (new Set(logins).size !== logins.length) {
    throw new Error("Login mobiles are not unique.");
  }
  return rows;
}

function buildPlanBody() {
  const plan = buildKairaliAdivadFlexGoldPlan({ durationMonths: 11, code: "KADGOLD11" });
  plan.name = "11 Month Gold";
  plan.displayName = "11 month gold";
  plan.description =
    "Pay any amount once in a calendar month for 11 months. Each payment buys 22K gold at the day's rate. The scheme matures in month 12.";
  plan.flexibleRules.flexiblePhase.maxPaymentsPerCycle = 1;
  plan.flexibleRules.capComputation.onZeroFlexiblePhaseTotal = "USE_MINIMUM";
  plan.termsText = `Kairali — 11 Month Gold

· One payment per calendar month, of any amount you choose.
· Each payment buys 22K gold at the day's rate.
· The scheme runs for 12 months and matures at the end of month 12.
· Benefit: zero making charges on your scheme gold when you purchase eligible jewellery.
· KYC is not required to enrol; bring ID when you visit for redemption.`;
  return validateCompletePlan(plan);
}

function schemeCycles(startDate, matured) {
  const calendar = buildCalendarMonthCycles({
    startDate,
    cycleCount: 12,
    firstInstallmentMode: "COLLECT_NOW",
  });
  const asOf = today();
  return calendar.map((row, index) => {
    const isClosureMonth = index === 11;
    if (matured && isClosureMonth) {
      return {
        cycle: row.cycle,
        capPaise: CLOSURE_MARKER_PAISE,
        paidPaise: CLOSURE_MARKER_PAISE,
        remainingPaise: 0,
        status: "PAID",
        expiresAt: row.expiresAt,
      };
    }
    const ended = row.expiresAt < asOf;
    return {
      cycle: row.cycle,
      capPaise: 0,
      paidPaise: 0,
      remainingPaise: 0,
      status: ended ? "EXPIRED" : "UPCOMING",
      expiresAt: row.expiresAt,
    };
  });
}

async function wipeCustomerData(tenantId, session) {
  const opts = { session };
  const wipe = (model, filter = { tenantId }) => model.collection.deleteMany(filter, opts);
  await wipe(LedgerEntry);
  await wipe(Payment);
  await wipe(PaymentIntent);
  await wipe(PaymentLink);
  await wipe(PaymentRefund);
  await wipe(Redemption);
  await wipe(EnrolmentOperation);
  await wipe(Scheme);
  await wipe(Customer);
  await wipe(SchemePlan);
  await wipe(Session, { tenantId, customerId: { $ne: null } });
  await wipe(Message);
  await wipe(Alert);
  await wipe(StaffNotification);
  await wipe(PushBroadcast);
  await wipe(PushDeviceDelivery);
  await wipe(DeviceRegistration, { tenantId, principalType: DevicePrincipalType.CUSTOMER });
  await wipe(ReminderDailyQuota);
  await wipe(CashHandover);
  await wipe(CashAdjustment);
  await wipe(CashStaffCustody);
  await wipe(Grievance);
  await wipe(OutboxEvent);
  await wipe(SettlementItem);
  await wipe(SettlementMismatch);
  await wipe(SettlementRun);
  await wipe(EcommerceCart);
  await wipe(EcommercePriceQuote);
  await wipe(EcommerceCustomerAddress);
  await wipe(EcommerceOrder);
}

async function main() {
  const rows = await readPassbooks();
  const planBody = buildPlanBody();
  await connectDatabase();
  const tenant = await Tenant.findOne({ code: CODE });
  if (!tenant) throw new Error(`${CODE} not found`);
  const branch = await mongoose.connection.collection("branches").findOne({ tenantId: tenant._id });
  if (!branch) throw new Error("Kairali branch missing");
  const owner = await User.findOne({ tenantId: tenant._id, role: "TENANT_OWNER" }).lean();
  if (!owner) throw new Error("Kairali owner missing");

  const asOf = today();
  const summary = {
    passbooks: rows.length,
    logins: rows.filter((row) => row.canLogin).length,
    noLogin: rows.filter((row) => !row.canLogin).length,
    active: 0,
    matured: 0,
    goldMg: 0,
  };
  for (const row of rows) {
    const calendar = buildCalendarMonthCycles({
      startDate: row.startDate,
      cycleCount: 12,
      firstInstallmentMode: "COLLECT_NOW",
    });
    if (calendar.at(-1).expiresAt < asOf) summary.matured += 1;
    else summary.active += 1;
    summary.goldMg += row.weightMg;
  }

  const current = {
    customers: await Customer.countDocuments({ tenantId: tenant._id }),
    schemes: await Scheme.countDocuments({ tenantId: tenant._id }),
    payments: await Payment.countDocuments({ tenantId: tenant._id }),
    messages: await Message.countDocuments({ tenantId: tenant._id }),
  };
  console.log(JSON.stringify({
    tenant: CODE,
    asOf,
    workbook: summary,
    current,
    goldGrams: Math.round(summary.goldMg) / 1000,
  }, null, 2));

  if (!APPLY) {
    console.log("Dry run only. Re-run with --apply --confirm KAIRALIADIVAD to clear and seed.");
    await disconnectDatabase();
    return;
  }
  if (CONFIRM !== CODE) throw new Error("Refusing to apply without --confirm KAIRALIADIVAD");

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const tenantId = tenant._id;
      await wipeCustomerData(tenantId, session);

      const planId = createId("spl");
      await SchemePlan.create(
        [
          {
            _id: planId,
            tenantId,
            ...planBody,
            status: SchemePlanStatus.ACTIVE,
            createdBy: owner._id,
          },
        ],
        { session },
      );

      const customers = [];
      const schemes = [];
      const ledger = [];
      let maxEnrolment = 0;

      rows.forEach((row, index) => {
        const customerId = createId("customer");
        const schemeId = createId("scheme");
        const calendar = buildCalendarMonthCycles({
          startDate: row.startDate,
          cycleCount: 12,
          firstInstallmentMode: "COLLECT_NOW",
        });
        const maturityDate = calendar.at(-1).expiresAt;
        const matured = maturityDate < asOf;
        const enrolmentNumber = `ENR-${row.ref.padStart(7, "0")}`;
        const enrolmentSeq = Number(row.ref);
        if (Number.isFinite(enrolmentSeq)) maxEnrolment = Math.max(maxEnrolment, enrolmentSeq);

        customers.push({
          _id: customerId,
          tenantId,
          branchId: branch._id,
          customerNumber: `CUS-${String(index + 1).padStart(6, "0")}`,
          passbookNumber: row.ref,
          name: row.name,
          mobile: row.loginMobile,
          address: row.address || undefined,
          status: CustomerStatus.ACTIVE,
          createdBy: owner._id,
        });
        schemes.push({
          _id: schemeId,
          tenantId,
          branchId: branch._id,
          customerId,
          planId,
          enrollmentNumber: enrolmentNumber,
          planSnapshot: planBody,
          valueBasis: planBody.valueBasis,
          paymentPattern: planBody.paymentPattern,
          status: matured ? SchemeStatus.MATURED : SchemeStatus.ACTIVE,
          startDate: row.startDate,
          maturityDate,
          installments: [],
          cycles: schemeCycles(row.startDate, matured),
          flexiblePhase: matured ? FlexiblePhase.CAPPED : FlexiblePhase.FLEXIBLE,
          ...(matured
            ? { lockedAveragePaise: CLOSURE_MARKER_PAISE, lockedAt: new Date(`${maturityDate}T00:00:00+05:30`) }
            : {}),
          ledgerNextSequence: 1,
          createdBy: owner._id,
        });
        ledger.push({
          _id: createId("led"),
          tenantId,
          branchId: branch._id,
          schemeId,
          customerId,
          type: LedgerEntryType.FREE_WINDOW_PAYMENT,
          sequence: 1,
          amountPaise: 0,
          weightMg: row.weightMg,
          description: `Opening 22K balance from passbook ${row.ref}`,
          actorType: AuditActorType.SYSTEM,
          actorId: owner._id,
          effectiveAt: new Date(`${row.startDate}T00:00:00+05:30`),
          metadata: { source: "KAIRALI_PASSBOOK_IMPORT", passbook: row.ref, grams: row.weightMg / 1000 },
        });
      });

      await Customer.insertMany(customers, { session });
      await Scheme.insertMany(schemes, { session });
      await LedgerEntry.insertMany(ledger, { session });
      await Counter.findOneAndUpdate(
        { _id: `${tenantId}:customer` },
        { $set: { value: rows.length } },
        { upsert: true, session },
      );
      await Counter.findOneAndUpdate(
        { _id: `${tenantId}:scheme` },
        { $set: { value: maxEnrolment } },
        { upsert: true, session },
      );
      tenant.featureFlags = tenant.featureFlags ?? new Map();
      if (typeof tenant.featureFlags.set === "function") {
        tenant.featureFlags.set("flexibleScheme", true);
        tenant.featureFlags.set("goldWeightScheme", true);
      } else {
        tenant.featureFlags.flexibleScheme = true;
        tenant.featureFlags.goldWeightScheme = true;
      }
      tenant.markModified("featureFlags");
      const snapshot = {
        ...(tenant.subscription?.planFeaturesSnapshot ?? {}),
        flexibleScheme: true,
        goldWeightScheme: true,
      };
      tenant.subscription = { ...(tenant.subscription?.toObject?.() ?? tenant.subscription ?? {}), planFeaturesSnapshot: snapshot };
      tenant.markModified("subscription");
      if (tenant.operations) {
        tenant.operations.schemesEnabled = true;
        tenant.markModified("operations");
      }
      tenant.version = Number(tenant.version ?? 0) + 1;
      await tenant.save({ session });
    });
  } finally {
    await session.endSession();
  }

  const tenantId = tenant._id;
  const [customers, schemes, plans, payments, messages, gold] = await Promise.all([
    Customer.countDocuments({ tenantId }),
    Scheme.countDocuments({ tenantId }),
    SchemePlan.find({ tenantId }).select("code name status").lean(),
    Payment.countDocuments({ tenantId }),
    Message.countDocuments({ tenantId }),
    LedgerEntry.aggregate([
      { $match: { tenantId, type: LedgerEntryType.FREE_WINDOW_PAYMENT } },
      { $group: { _id: null, weightMg: { $sum: "$weightMg" }, rows: { $sum: 1 } } },
    ]),
  ]);
  const verify = {
    tenant: CODE,
    asOf,
    ...summary,
    goldGrams: Math.round(summary.goldMg) / 1000,
    db: { customers, schemes, plans, payments, messages, ledger: gold[0] ?? null },
    currentMonth: monthKey(),
  };
  console.log(JSON.stringify(verify, null, 2));
  if (customers !== rows.length || schemes !== rows.length || payments !== 0 || (gold[0]?.rows ?? 0) !== rows.length) {
    throw new Error("Seed counts do not match the workbook.");
  }
  await disconnectDatabase();
}

main().catch(async (err) => {
  console.error(err);
  try { await disconnectDatabase(); } catch { /* already closed */ }
  process.exit(1);
});
