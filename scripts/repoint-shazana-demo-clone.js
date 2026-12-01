/**
 * Production auth requires demo JWTs on `isDemo: true` tenants. Shazana went live on SHAZANAGOLDD,
 * so demo share links must point at an isolated clone (`SHAZANADEMO`) for /app/profile to work
 * without a backend deploy.
 *
 *   npm run repoint:shazana-demo-clone
 */
import process from "node:process";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import {
  CustomerStatus,
  PlanTier,
  SchemePlanStatus,
  TenantStatus,
} from "../src/constants/enums.js";
import { nextSequence } from "../src/services/sequence.service.js";
import { createId } from "../src/lib/ids.js";
import { today } from "../src/lib/date.js";
import {
  Branch,
  Customer,
  DemoInstance,
  GoldRate,
  SchemePlan,
  Tenant,
} from "../src/models/index.js";
import { copyTenantIntegrationSecrets } from "./lib/copy-tenant-integration-secrets.js";
import { seedShazanaFlexDemoShowcase } from "./lib/shazana-flex-demo-showcase.js";

const LIVE_CODE = (process.env.TENANT_CODE ?? "SHAZANAGOLDD").trim().toUpperCase();
const DEMO_CODE = (process.env.DEMO_TENANT_CODE ?? "SHAZANADEMO").trim().toUpperCase();
const FLEX_CODE = "FLEXI11";

async function ensureDemoTenant(live) {
  let demo = await Tenant.findOne({ code: DEMO_CODE });
  if (demo) return demo;

  const tenantId = createId("tenant");
  const branchId = createId("branch");
  await Tenant.create({
    _id: tenantId,
    code: DEMO_CODE,
    name: live.name,
    displayName: live.displayName,
    status: TenantStatus.ACTIVE,
    goLiveAt: new Date(),
    isDemo: true,
    address: live.address,
    branding: live.branding,
    settings: live.settings,
    operations: {
      ...live.operations,
      ecommerceEnabled: false,
      ecommercePaymentsRolloutEnabled: false,
    },
    featureFlags: live.featureFlags,
    subscription: {
      ...live.subscription,
      tier: live.subscription?.tier ?? PlanTier.GROWTH,
      status: "ACTIVE",
      planFeaturesSnapshot: {
        ...(live.subscription?.planFeaturesSnapshot ?? {}),
        flexibleScheme: true,
        ecommerce: false,
        ecommercePayments: false,
      },
    },
  });

  await Branch.create({
    _id: branchId,
    tenantId,
    code: "MAIN",
    name: "Shazana Demo",
    isHeadOffice: true,
    active: true,
    address: live.address ?? { line1: "Demo", city: "Showroom", state: "Kerala", pincode: "682001" },
  });

  demo = await Tenant.findOne({ code: DEMO_CODE });
  await copyTenantIntegrationSecrets({
    sourceCode: LIVE_CODE,
    targetCode: DEMO_CODE,
    preserveTargetEcommerce: true,
  });
  return demo;
}

async function ensureFlexiAmalCustomer(demo) {
  const existing = await Customer.findOne({ tenantId: demo._id, name: "Flexi Amal" });
  if (existing) return existing;
  const branch =
    (await Branch.findOne({ tenantId: demo._id, isHeadOffice: true, active: true })) ??
  null;
  if (!branch) throw new Error("Demo branch missing.");
  const seq = await nextSequence(demo._id, "customer");
  return Customer.create({
    _id: createId("customer"),
    tenantId: demo._id,
    branchId: branch._id,
    customerNumber: `CUS-${String(seq).padStart(6, "0")}`,
    passbookNumber: "CUS-DEMO-FLEXI",
    name: "Flexi Amal",
    mobile: "9847901234",
    status: CustomerStatus.ACTIVE,
    isDemo: true,
  });
}

async function ensureFlexPlan(live, demo) {
  const livePlan = await SchemePlan.findOne({
    tenantId: live._id,
    code: FLEX_CODE,
    status: SchemePlanStatus.ACTIVE,
  }).lean();
  if (!livePlan) throw new Error(`Active ${FLEX_CODE} missing on ${LIVE_CODE}.`);

  let demoPlan = await SchemePlan.findOne({ tenantId: demo._id, code: FLEX_CODE });
  if (!demoPlan) {
    const { _id, tenantId: _t, createdAt, updatedAt, ...body } = livePlan;
    demoPlan = await SchemePlan.create({
      _id: createId("plan"),
      tenantId: demo._id,
      ...body,
      version: 1,
    });
  }

  const rate = await GoldRate.findOne({ tenantId: live._id }).sort({ effectiveDate: -1 }).lean();
  if (rate) {
    const has = await GoldRate.exists({ tenantId: demo._id });
    if (!has) {
      await GoldRate.create({
        _id: createId("goldRate"),
        tenantId: demo._id,
        branchId: null,
        ratePerGramPaise: rate.ratePerGramPaise,
        effectiveDate: today(),
        purity: rate.purity ?? "22K",
        source: "MANUAL",
      });
    }
  }
  return demoPlan;
}

async function repointInstances(demoTenantId, instanceFilter) {
  const generationId = createId("dgen");
  const instances = await DemoInstance.find(instanceFilter).lean();
  for (const inst of instances) {
    await DemoInstance.updateOne(
      { _id: inst._id },
      {
        $set: {
          activeTenantId: demoTenantId,
          activeGenerationId: generationId,
          status: "READY",
          disabledAt: null,
        },
        $inc: { version: 1 },
      },
    );
  }
  await Tenant.updateOne(
    { _id: demoTenantId },
    { $set: { demoInstanceId: instances[0]?._id ?? null }, $inc: { version: 1 } },
  );
  return { generationId, count: instances.length };
}

async function main() {
  await connectDatabase();
  const live = await Tenant.findOne({ code: LIVE_CODE }).lean();
  if (!live) throw new Error(`Live tenant ${LIVE_CODE} not found.`);

  const demo = await ensureDemoTenant(live);
  const flexPlan = await ensureFlexPlan(live, demo);
  await ensureFlexiAmalCustomer(demo);
  await seedShazanaFlexDemoShowcase(demo._id, flexPlan._id);

  const { generationId, count } = await repointInstances(demo._id, {
    $or: [
      { _id: live.demoInstanceId },
      { activeTenantId: live._id },
      { prospectName: /shazana/i, status: "READY" },
    ],
  });

  console.log("\n=== Shazana demo → isolated clone ===\n");
  console.log(`Live tenant:   ${LIVE_CODE} (unchanged, isDemo: false)`);
  console.log(`Demo tenant:   ${DEMO_CODE} (isDemo: true)`);
  console.log(`Instances:     ${count} repointed`);
  console.log(`Generation:    ${generationId}`);
  console.log("\nRe-open the demo share URL (hard refresh / clear site data if needed).\n");

  await disconnectDatabase();
}

main().catch(async (err) => {
  console.error(err.message ?? err);
  await disconnectDatabase().catch(() => {});
  process.exit(1);
});