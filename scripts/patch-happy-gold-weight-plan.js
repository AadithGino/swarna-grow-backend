/**
 * Add Happy Gold’s 12-month gold-weight plan (unlimited payments, no bonus).
 * Does not wipe the tenant or touch the existing 11+1 cash plans.
 *
 *   npm run patch:happy-gold-weight
 */
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { SchemePlanStatus, TenantRole, UserStatus } from "../src/constants/enums.js";
import { createId } from "../src/lib/ids.js";
import { validateCompletePlan } from "../src/lib/plan-merge.js";
import { Scheme, SchemePlan, Tenant, User } from "../src/models/index.js";
import { buildHappyGoldWeightPlan, HAPPY_GOLD_WEIGHT_PLAN_CODE } from "./lib/happy-gold-weight-plan.js";

const TENANT_CODE = "HAPPYGOLD";

async function main() {
  await connectDatabase();
  const tenant = await Tenant.findOne({ code: TENANT_CODE });
  if (!tenant) throw new Error(`Tenant ${TENANT_CODE} not found — run npm run seed:happy-gold first.`);

  const owner = await User.findOne({
    tenantId: tenant._id,
    role: TenantRole.TENANT_OWNER,
    status: UserStatus.ACTIVE,
  });

  const body = validateCompletePlan(buildHappyGoldWeightPlan());
  const existing = await SchemePlan.findOne({ tenantId: tenant._id, code: HAPPY_GOLD_WEIGHT_PLAN_CODE });
  let plan;
  if (existing) {
    const enrolled = await Scheme.countDocuments({ tenantId: tenant._id, planId: existing._id });
    if (enrolled > 0) {
      throw new Error(
        `${HAPPY_GOLD_WEIGHT_PLAN_CODE} already has ${enrolled} enrolment(s). Refusing to rewrite financial rules.`,
      );
    }
    existing.set({ ...body, status: SchemePlanStatus.ACTIVE, version: existing.version + 1 });
    await existing.save();
    plan = existing;
    console.log(`Updated ${plan.code} (no enrolments).`);
  } else {
    plan = await SchemePlan.create({
      _id: createId("plan"),
      tenantId: tenant._id,
      ...body,
      createdBy: owner?._id,
      version: 1,
    });
    console.log(`Created ${plan.code}.`);
  }

  tenant.featureFlags ??= {};
  tenant.featureFlags.flexibleScheme = true;
  tenant.subscription ??= {};
  tenant.subscription.planFeaturesSnapshot = {
    ...(tenant.subscription.planFeaturesSnapshot?.toObject?.() ?? tenant.subscription.planFeaturesSnapshot ?? {}),
    flexibleScheme: true,
    goldWeightScheme: true,
  };
  tenant.markModified("featureFlags");
  tenant.markModified("subscription");
  tenant.version = (tenant.version ?? 0) + 1;
  await tenant.save();

  console.log("\n=== Happy Gold weight plan ===\n");
  console.log(`  · ${plan.code} — ${plan.displayName}`);
  console.log("    12 months, unlimited payments (₹100–₹1,00,000 each), gold weight, no bonus.");
  console.log("    One closure month is required after the 12 months (platform rule).");
  console.log("    Flexible schemes and gold-weight schemes are enabled on HAPPYGOLD.\n");

  await disconnectDatabase();
}

main().catch(async (err) => {
  console.error(err);
  await disconnectDatabase();
  process.exit(1);
});
