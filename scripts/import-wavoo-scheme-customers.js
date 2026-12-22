/**
 * Replace WAVOO scheme customers with the rows in
 * "WAVOO – Gold Scheme Customer Database.xlsx".
 *
 * Dry run (default):
 *   node --env-file=.env scripts/import-wavoo-scheme-customers.js
 * Apply:
 *   node --env-file=.env scripts/import-wavoo-scheme-customers.js --apply --confirm WAVOO
 *
 * Keeps the tenant, staff, branches, plans, gold-rate history, and ecommerce catalog.
 * Clears WAVOO customers, enrolments, payments, and related scheme rows, then seeds the sheet.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import ExcelJS from "exceljs";
import dayjs from "dayjs";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import {
  CustomerStatus,
  TenantRole,
  UserStatus,
  UserType,
} from "../src/constants/enums.js";
import { createId } from "../src/lib/ids.js";
import {
  Branch,
  Customer,
  EcommerceCart,
  EcommerceOrder,
  EcommercePriceQuote,
  GoldRate,
  LedgerEntry,
  Payment,
  PaymentIntent,
  PaymentLink,
  PaymentRefund,
  Redemption,
  Scheme,
  SchemePlan,
  Tenant,
  User,
} from "../src/models/index.js";
import { enrol } from "../src/services/scheme.service.js";
import { recordPayment } from "../src/services/payment.service.js";
import { nextSequence } from "../src/services/sequence.service.js";

const TENANT_CODE = "WAVOO";
const WORKBOOK = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../WAVOO – Gold Scheme Customer Database.xlsx",
);

const SHEETS = [
  { name: "WAVOO FLEXI GOLD SAVINGS PLAN", planCode: "WAVOOFLEXI", scheme: "FLEX", gold: false, stride: 4, receiptOffset: 2, modeOffset: 3 },
  { name: "WAVOO SMART GOLD PLAN (2)", planCode: "WAVOOSMART", scheme: "SMART", gold: true, stride: 6, receiptOffset: 4, modeOffset: 5 },
  { name: "WAVOO PREMIUM GOLD SAVING PLAN", planCode: "WAVOOPREMIUM", scheme: "PREM", gold: true, stride: 6, receiptOffset: 4, modeOffset: 5 },
];

const APPLY = process.argv.includes("--apply");
const CONFIRM = process.argv.includes("--confirm")
  ? process.argv[process.argv.indexOf("--confirm") + 1]
  : "";

function cellText(value) {
  if (value == null) return "";
  if (value instanceof Date) return dayjs(value).format("YYYY-MM-DD");
  if (typeof value === "object") {
    if (value.text) return String(value.text).trim();
    if (value.result != null) return cellText(value.result);
    if (value.richText) return value.richText.map((part) => part.text).join("").trim();
  }
  return String(value).trim();
}

function parseDate(raw, fallbackYear = 2026) {
  const text = cellText(raw);
  if (!text || text === "None") return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const match = text.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/);
  if (!match) return "";
  let year = match[3];
  if (year.length === 2) year = `20${year}`;
  if (year.length === 3) year = String(fallbackYear);
  const day = match[1].padStart(2, "0");
  const month = match[2].padStart(2, "0");
  const iso = `${year}-${month}-${day}`;
  return dayjs(iso).isValid() ? iso : "";
}

function digits(raw) {
  return cellText(raw).replace(/\D/g, "");
}

function indianMobile(raw) {
  let value = digits(raw);
  if (value.length === 12 && value.startsWith("91")) value = value.slice(2);
  if (value.length === 11 && value.startsWith("0")) value = value.slice(1);
  if (/^[6-9]\d{9}$/.test(value)) return `+91${value}`;
  return "";
}

function rupeesToPaise(raw) {
  const text = cellText(raw).replace(/,/g, "");
  if (!text) return 0;
  const amount = Number(text);
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  return Math.round(amount * 100);
}

function rateToPaise(raw) {
  const text = cellText(raw).replace(/,/g, "");
  const rate = Number(text);
  if (!Number.isFinite(rate) || rate <= 0) return 0;
  return Math.round(rate * 100);
}

function gramsToMg(raw) {
  const grams = Number(cellText(raw));
  if (!Number.isFinite(grams) || grams <= 0) return 0;
  return Math.round(grams * 1000);
}

function normalizeAppId(raw, scheme) {
  const text = cellText(raw).toUpperCase().replace(/\s+/g, " ");
  const match = text.match(/WAV\s*-?\s*(FLEX|SMART|PREM)\s*-?\s*(\d+)/);
  if (!match) return "";
  const seq = match[2].padStart(3, "0");
  return `WAV - ${scheme} - ${seq}`;
}

function mapMode(raw) {
  const mode = cellText(raw).toUpperCase();
  if (mode === "CARD") return "CARD";
  if (mode === "BANK" || mode === "BANK_TRANSFER") return "BANK_TRANSFER";
  if (mode === "GPAY" || mode === "ONLINE" || mode === "UPI") return "UPI";
  return "CASH";
}

function paidAt(isoDate) {
  return dayjs(`${isoDate}T12:00:00+05:30`).toDate();
}

async function readWorkbook() {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(WORKBOOK);
  const enrolments = [];
  for (const sheet of SHEETS) {
    const worksheet = workbook.getWorksheet(sheet.name);
    if (!worksheet) throw new Error(`Sheet missing: ${sheet.name}`);
    worksheet.eachRow((row, rowNumber) => {
      if (rowNumber < 5) return;
      const name = cellText(row.getCell(3).value);
      const appIdRaw = cellText(row.getCell(2).value);
      if (!name || !appIdRaw) return;
      const payments = [];
      for (let month = 0; month < 11; month += 1) {
        const base = 14 + month * sheet.stride;
        const amountPaise = rupeesToPaise(row.getCell(base + 1).value);
        if (!amountPaise) continue;
        const date = parseDate(row.getCell(base).value);
        payments.push({
          month: month + 1,
          date,
          amountPaise,
          ratePerGramPaise: sheet.gold ? rateToPaise(row.getCell(base + 2).value) : 0,
          weightMg: sheet.gold ? gramsToMg(row.getCell(base + 3).value) : 0,
          receipt: cellText(row.getCell(base + sheet.receiptOffset).value).replace(/\.0$/, ""),
          mode: mapMode(row.getCell(base + sheet.modeOffset).value),
          modeRaw: cellText(row.getCell(base + sheet.modeOffset).value),
        });
      }
      enrolments.push({
        sheet: sheet.scheme,
        planCode: sheet.planCode,
        gold: sheet.gold,
        rowNumber,
        legacyId: cellText(row.getCell(1).value),
        appId: normalizeAppId(appIdRaw, sheet.scheme),
        appIdRaw,
        name,
        mobileRaw: cellText(row.getCell(4).value),
        whatsappRaw: cellText(row.getCell(5).value),
        mobile: indianMobile(row.getCell(4).value) || indianMobile(row.getCell(5).value),
        address: cellText(row.getCell(6).value),
        joined: parseDate(row.getCell(7).value),
        payments,
      });
    });
  }
  return enrolments;
}

function normalizeAddress(value) {
  return cellText(value).toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function resolveMobiles(enrolments) {
  const notes = [];
  const mobilesByName = new Map();
  for (const row of enrolments) {
    if (!row.mobile) continue;
    const key = row.name.toUpperCase();
    const set = mobilesByName.get(key) ?? new Set();
    set.add(row.mobile);
    mobilesByName.set(key, set);
  }
  for (const row of enrolments) {
    if (row.mobile) continue;
    const sameName = [...(mobilesByName.get(row.name.toUpperCase()) ?? [])];
    if (sameName.length === 1) {
      row.mobile = sameName[0];
      notes.push(`${row.appId} ${row.name}: used the mobile already stored for this name`);
      continue;
    }
    const address = normalizeAddress(row.address);
    const addressMatch = enrolments.find((other) => other.mobile && other.name.toUpperCase() === row.name.toUpperCase() && normalizeAddress(other.address) === address);
    if (addressMatch) {
      row.mobile = addressMatch.mobile;
      notes.push(`${row.appId} ${row.name}: used the mobile already on the matching name and address`);
    }
  }
  const placeholderByPerson = new Map();
  let placeholder = 1;
  for (const row of enrolments) {
    if (row.mobile) continue;
    const personKey = `${row.name.toUpperCase()}|${normalizeAddress(row.address)}`;
    if (!placeholderByPerson.has(personKey)) {
      const serial = String(placeholder).padStart(4, "0");
      placeholderByPerson.set(personKey, `+91600000${serial}`);
      placeholder += 1;
    }
    row.mobile = placeholderByPerson.get(personKey);
    row.placeholderMobile = true;
    notes.push(`${row.appId} ${row.name}: sheet has no mobile, stored ${row.mobile} until the shop supplies one`);
  }
  return notes;
}

function assignPassbooks(enrolments) {
  const notes = [];
  const seen = new Map();
  for (const row of enrolments) {
    if (!row.appId) throw new Error(`Unreadable App Customer ID on ${row.sheet} row ${row.rowNumber}: ${row.appIdRaw}`);
    if (seen.has(row.appId)) {
      const unique = `${row.appId} / ${row.legacyId || row.rowNumber}`;
      notes.push(`${row.appId} is duplicated; ${row.name} stored as ${unique}`);
      row.appId = unique;
    }
    seen.set(row.appId, row);
  }
  return notes;
}

function groupCustomers(enrolments) {
  const groups = new Map();
  for (const row of enrolments) {
    const list = groups.get(row.mobile) ?? [];
    list.push(row);
    groups.set(row.mobile, list);
  }
  return [...groups.entries()].map(([mobile, rows]) => {
    const names = [...new Set(rows.map((row) => row.name))];
    const addresses = [...new Set(rows.map((row) => row.address).filter(Boolean))];
    return {
      mobile,
      name: names.join(" / "),
      address: addresses[0] ?? "",
      placeholderMobile: rows.some((row) => row.placeholderMobile),
      passbookNumber: rows.map((row) => row.appId).join(" / "),
      enrolments: rows,
    };
  });
}

function assignReceipts(enrolments) {
  const used = new Map();
  for (const enrolment of enrolments) {
    for (const payment of enrolment.payments) {
      const original = payment.receipt || `${enrolment.appId}-M${payment.month}`;
      const count = (used.get(original) ?? 0) + 1;
      used.set(original, count);
      payment.receiptNumber = count === 1 ? original : `${original}-${count}`;
      payment.receiptOriginal = original;
    }
  }
}

async function wipeWavooCustomers(tenantId) {
  const orders = await EcommerceOrder.countDocuments({ tenantId });
  if (orders > 0) {
    throw new Error(`WAVOO has ${orders} shop orders. Refusing to delete customers while orders exist.`);
  }
  const customerIds = (await Customer.find({ tenantId }).select("_id").lean()).map((row) => row._id);
  await LedgerEntry.collection.deleteMany({ tenantId });
  await Payment.collection.deleteMany({ tenantId });
  await PaymentIntent.deleteMany({ tenantId });
  await PaymentLink.deleteMany({ tenantId });
  await PaymentRefund.deleteMany({ tenantId });
  await Redemption.deleteMany({ tenantId });
  await Scheme.collection.deleteMany({ tenantId });
  if (customerIds.length) {
    await EcommerceCart.deleteMany({ tenantId, customerId: { $in: customerIds } });
    await EcommercePriceQuote.deleteMany({ tenantId, customerId: { $in: customerIds } });
  }
  await Customer.collection.deleteMany({ tenantId });
  return customerIds.length;
}

async function ensureTodayRate(tenantId, ownerId) {
  const today = dayjs().format("YYYY-MM-DD");
  const existing = await GoldRate.findOne({ tenantId, purity: "22K", effectiveDate: today }).sort({ createdAt: -1 }).lean();
  if (existing) return null;
  const previous = await GoldRate.findOne({ tenantId, purity: "22K" }).sort({ effectiveDate: -1, createdAt: -1 }).lean();
  if (!previous) throw new Error("WAVOO has no 22K gold rate to use while recording gold-weight payments.");
  const created = await GoldRate.create({
    _id: createId("goldRate"),
    tenantId,
    branchId: null,
    ratePerGramPaise: previous.ratePerGramPaise,
    effectiveDate: today,
    purity: "22K",
    source: "WAVOO_MIGRATION_TEMP",
    enteredBy: ownerId,
  });
  return created._id;
}

async function patchGoldPayment(paymentId, payment) {
  if (!payment.ratePerGramPaise || !payment.weightMg) return;
  await Payment.collection.updateOne(
    { _id: paymentId },
    { $set: { ratePerGramPaise: payment.ratePerGramPaise, weightMg: payment.weightMg } },
  );
  await LedgerEntry.collection.updateMany(
    { paymentId },
    { $set: { ratePerGramPaise: payment.ratePerGramPaise, weightMg: payment.weightMg } },
  );
}

async function main() {
  const enrolments = await readWorkbook();
  const mobileNotes = resolveMobiles(enrolments);
  const passbookNotes = assignPassbooks(enrolments);
  assignReceipts(enrolments);
  const customers = groupCustomers(enrolments);
  const paymentCount = enrolments.reduce((sum, row) => sum + row.payments.length, 0);
  const missingDates = enrolments.flatMap((row) => row.payments.filter((payment) => !payment.date).map((payment) => `${row.appId} M${payment.month}`));
  if (missingDates.length) throw new Error(`Payment dates missing: ${missingDates.join(", ")}`);

  console.log(JSON.stringify({
    enrolments: enrolments.length,
    customers: customers.length,
    payments: paymentCount,
    placeholderMobiles: customers.filter((row) => row.placeholderMobile).length,
    notes: [...mobileNotes, ...passbookNotes],
  }, null, 2));

  if (!APPLY) {
    console.log("Dry run only. Re-run with --apply --confirm WAVOO to clear and seed.");
    return;
  }
  if (CONFIRM !== TENANT_CODE) throw new Error("Refusing to apply without --confirm WAVOO");

  await connectDatabase();
  const tenant = await Tenant.findOne({ code: TENANT_CODE });
  if (!tenant) throw new Error("WAVOO tenant missing");
  const owner = await User.findOne({ tenantId: tenant._id, role: TenantRole.TENANT_OWNER, status: UserStatus.ACTIVE }).lean();
  const branch = await Branch.findOne({ tenantId: tenant._id, isHeadOffice: true }).lean();
  const plans = await SchemePlan.find({ tenantId: tenant._id, status: "ACTIVE" }).lean();
  const planByCode = Object.fromEntries(plans.map((plan) => [plan.code, plan]));
  for (const code of ["WAVOOFLEXI", "WAVOOSMART", "WAVOOPREMIUM"]) {
    if (!planByCode[code]) throw new Error(`Active plan ${code} missing`);
  }
  if (!owner || !branch) throw new Error("WAVOO owner or head office missing");

  const removed = await wipeWavooCustomers(tenant._id);
  tenant.operations = tenant.operations ?? {};
  tenant.operations.passbookNumberFormat = "WAV - FLEX|SMART|PREM - {seq:3}";
  tenant.markModified("operations");
  await tenant.save();

  const tempRateId = await ensureTodayRate(tenant._id, owner._id);
  const ctxBase = {
    auth: { id: owner._id, tenantId: tenant._id, type: UserType.TENANT_USER, role: owner.role },
    scope: { tenantId: tenant._id },
    tenant: tenant.toObject(),
    baseUrl: "/api/v1/admin",
    headers: { "user-agent": "import-wavoo-scheme-customers" },
    ip: "127.0.0.1",
    query: {},
    params: {},
  };

  let seededPayments = 0;
  for (const group of customers) {
    const customerNumber = await nextSequence(tenant._id, "customer");
    const customer = await Customer.create({
      _id: createId("customer"),
      tenantId: tenant._id,
      branchId: branch._id,
      customerNumber: `C${String(customerNumber).padStart(4, "0")}`,
      passbookNumber: group.passbookNumber,
      name: group.name,
      mobile: group.mobile,
      address: group.address || undefined,
      status: CustomerStatus.ACTIVE,
      createdBy: owner._id,
    });

    for (const enrolment of group.enrolments) {
      const startDate = enrolment.joined || enrolment.payments[0]?.date;
      if (!startDate) throw new Error(`${enrolment.appId} has no join date or payment date`);
      const amountPaise = enrolment.payments[0]?.amountPaise;
      if (!amountPaise) throw new Error(`${enrolment.appId} has no payment amount`);
      const enrolled = await enrol({
        ...ctxBase,
        body: {
          customerId: customer._id,
          planId: planByCode[enrolment.planCode]._id,
          branchId: branch._id,
          installmentAmountPaise: amountPaise,
          firstInstallmentMode: "START_NEXT_CYCLE",
          startDate,
        },
      });
      const schemeId = enrolled._id ?? enrolled.id;
      await Scheme.collection.updateOne(
        { _id: schemeId, tenantId: tenant._id },
        { $set: { enrollmentNumber: enrolment.appId, createdAt: paidAt(startDate) } },
      );

      for (const payment of enrolment.payments) {
        const scheme = await Scheme.findById(schemeId);
        const recorded = await recordPayment(
          {
            ...ctxBase,
            body: {
              schemeId,
              amountPaise: payment.amountPaise,
              mode: payment.mode,
              expectedVersion: scheme.version,
              reference: payment.receiptOriginal,
              remarks: `Sheet receipt ${payment.receiptOriginal}${payment.modeRaw ? ` · ${payment.modeRaw}` : ""}`,
            },
          },
          { paidAt: paidAt(payment.date) },
        );
        await Payment.collection.updateOne(
          { _id: recorded._id },
          { $set: { receiptNumber: payment.receiptNumber, createdAt: paidAt(payment.date), updatedAt: paidAt(payment.date), paidAt: paidAt(payment.date) } },
        );
        await LedgerEntry.collection.updateMany(
          { tenantId: tenant._id, paymentId: recorded._id },
          { $set: { createdAt: paidAt(payment.date), updatedAt: paidAt(payment.date), effectiveAt: paidAt(payment.date) } },
        );
        if (enrolment.gold) await patchGoldPayment(recorded._id, payment);
        seededPayments += 1;
      }
    }
    await Customer.collection.updateOne(
      { _id: customer._id },
      { $set: { createdAt: paidAt(group.enrolments[0].joined || group.enrolments[0].payments[0].date) } },
    );
  }

  if (tempRateId) await GoldRate.collection.deleteOne({ _id: tempRateId, tenantId: tenant._id, source: "WAVOO_MIGRATION_TEMP" });

  const verify = {
    removedCustomers: removed,
    customers: await Customer.countDocuments({ tenantId: tenant._id }),
    schemes: await Scheme.countDocuments({ tenantId: tenant._id }),
    payments: await Payment.countDocuments({ tenantId: tenant._id, status: "SUCCESS" }),
    passbooks: await Customer.countDocuments({ tenantId: tenant._id, passbookNumber: /^WAV - / }),
  };
  console.log(JSON.stringify({ seededPayments, verify }, null, 2));
  if (verify.customers !== customers.length || verify.schemes !== enrolments.length || verify.payments !== paymentCount) {
    throw new Error("Seed counts do not match the workbook.");
  }
  await disconnectDatabase();
}

main().catch(async (error) => {
  console.error(error);
  try { await disconnectDatabase(); } catch { /* already closed */ }
  process.exit(1);
});
