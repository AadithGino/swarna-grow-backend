/**
 * Swap KAIRALIADIVAD fixed gold plans → flexible gold-weight (any amount / any time).
 * Does not wipe customers — deactivates old KAD11G* plans only.
 *
 *   npm run patch:kairali-adivad-flex-gold
 */
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { SchemePlanStatus, TenantRole, UserStatus } from "../src/constants/enums.js";
import { createId } from "../src/lib/ids.js";
import { validateCompletePlan } from "../src/lib/plan-merge.js";
import { Payment, Scheme, SchemePlan, Tenant, User } from "../src/models/index.js";
import {
  buildCalendarMonthCycles,
  buildFlexibleSchemeCycleRows,
  maturityDateFromCalendarCycles,
} from "../src/lib/calendar-cycle.js";
import {
  buildKairaliAdivadFlexGoldPlan,
  KAIRALI_ADIVAD_PLAN_DURATIONS,
} from "./lib/kairali-adivad-flex-gold-plan.js";

const TENANT_CODE = "KAIRALIADIVAD";
const LEGACY_CODES = ["KAD11G2K", "KAD11G5K", "KAD11G10K"];

async function main() {
  await connectDatabase();
  const tenant = await Tenant.findOne({ code: TENANT_CODE });
  if (!tenant) throw new Error(`Tenant ${TENANT_CODE} not found — run npm run seed:kairali-adivad first.`);

  const owner = await User.findOne({
    tenantId: tenant._id,
    role: TenantRole.TENANT_OWNER,
    status: UserStatus.ACTIVE,
  });

  await SchemePlan.updateMany(
    { tenantId: tenant._id, code: { $in: LEGACY_CODES } },
    { $set: { status: SchemePlanStatus.INACTIVE }, $inc: { version: 1 } },
  );

  const terms = buildKairaliAdivadFlexGoldPlan().termsText;
  const created = [];
  for (const durationMonths of KAIRALI_ADIVAD_PLAN_DURATIONS) {
    const body = validateCompletePlan(buildKairaliAdivadFlexGoldPlan({ durationMonths }));
    const code = body.code;
    const existing = await SchemePlan.findOne({ tenantId: tenant._id, code });
    if (existing) {
      existing.set({ ...body, status: SchemePlanStatus.ACTIVE, version: existing.version + 1 });
      await existing.save();
      created.push(existing);
    } else {
      created.push(
        await SchemePlan.create({
          _id: createId("plan"),
          tenantId: tenant._id,
          ...body,
          createdBy: owner?._id,
          version: 1,
        }),
      );
    }
  }

  tenant.operations ??= {};
  tenant.operations.termsAndConditions = terms;
  tenant.featureFlags ??= {};
  tenant.featureFlags.flexibleScheme = true;
  tenant.subscription ??= {};
  tenant.subscription.planFeaturesSnapshot = {
    ...(tenant.subscription.planFeaturesSnapshot ?? {}),
    flexibleScheme: true,
    goldWeightScheme: true,
  };
  tenant.markModified("operations");
  tenant.markModified("featureFlags");
  tenant.markModified("subscription");
  tenant.version += 1;
  await tenant.save();

  console.log("\n=== KAIRALIADIVAD flex gold plans ===\n");
  console.log(`Deactivated: ${LEGACY_CODES.join(", ")}`);
  for (const p of created) {
    console.log(`  · ${p.code} — ${p.displayName} (FLEXIBLE gold weight)`);
  }
  let schemesFixed = 0;
  for (const scheme of await Scheme.find({
    tenantId: tenant._id,
    paymentPattern: "FLEXIBLE",
    status: { $in: ["ACTIVE", "PENDING_PAYMENT", "LOCKED"] },
  })) {
    const paid = await Payment.countDocuments({ tenantId: tenant._id, schemeId: scheme._id });
    if (paid > 0) continue;
    const durationMonths = scheme.planSnapshot?.durationMonths ?? 12;
    const cycles = buildFlexibleSchemeCycleRows({
      startDate: scheme.startDate,
      durationMonths,
      firstInstallmentMode: "COLLECT_NOW",
    });
    const maturityDate =
      maturityDateFromCalendarCycles(
        buildCalendarMonthCycles({
          startDate: scheme.startDate,
          cycleCount: durationMonths,
          firstInstallmentMode: "COLLECT_NOW",
        }),
      ) ?? scheme.maturityDate;
    if (scheme.planSnapshot?.scheduleRules) {
      scheme.planSnapshot.scheduleRules.firstInstallmentModeDefault = "COLLECT_NOW";
      scheme.planSnapshot.scheduleRules.firstInstallmentModeEditable = false;
    }
    scheme.set({ cycles, maturityDate, status: "ACTIVE" });
    scheme.version += 1;
    await scheme.save();
    schemesFixed += 1;
  }
  if (schemesFixed > 0) {
    console.log(`Rebuilt cycles (COLLECT_NOW) for ${schemesFixed} flex scheme(s) with no payments yet.`);
  }
  console.log("\nNew enrolments: first payment window opens in the enrolment month (not next month).\n");

  await disconnectDatabase();
}

main().catch(async (err) => {
  console.error(err.message ?? err);
  await disconnectDatabase().catch(() => {});
  process.exit(1);
});