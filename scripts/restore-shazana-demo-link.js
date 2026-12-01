/**
 * Re-attach Shazana's Demo Builder link to the live SHAZANAGOLDD tenant and seed the
 * Flexi Amal showcase customer (demo-link sign-in only — real customers use OTP login).
 *
 *   npm run restore:shazana-demo-link
 */
import process from "node:process";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { DemoInstanceStatus, SchemePlanStatus } from "../src/constants/enums.js";
import { createId } from "../src/lib/ids.js";
import { DemoInstance, SchemePlan, Tenant } from "../src/models/index.js";
import { seedShazanaFlexDemoShowcase } from "./lib/shazana-flex-demo-showcase.js";

const DEFAULT_TENANT_CODE = "SHAZANAGOLDD";
const FLEX_CODE = "FLEXI11";

async function main() {
  await connectDatabase();
  const code = (process.env.TENANT_CODE ?? DEFAULT_TENANT_CODE).trim().toUpperCase();
  const tenant = await Tenant.findOne({ code }).lean();
  if (!tenant) throw new Error(`Tenant ${code} not found.`);

  const plan = await SchemePlan.findOne({
    tenantId: tenant._id,
    code: FLEX_CODE,
    status: SchemePlanStatus.ACTIVE,
  }).lean();
  if (!plan) {
    throw new Error(`Active ${FLEX_CODE} plan required — run convert:shazana or patch:shazana-flex-6-5 first.`);
  }

  const instance = tenant.demoInstanceId
    ? await DemoInstance.findById(tenant.demoInstanceId).lean()
    : await DemoInstance.findOne({ prospectName: /shazana/i, status: DemoInstanceStatus.READY }).sort({ updatedAt: -1 }).lean();

  if (!instance) {
    throw new Error("No DemoInstance found for Shazana — create one in Platform Demo Builder.");
  }

  const generationId = createId("dgen");
  const { customer, scheme } = await seedShazanaFlexDemoShowcase(tenant._id, plan._id);

  await DemoInstance.updateOne(
    { _id: instance._id },
    {
      $set: {
        status: DemoInstanceStatus.READY,
        activeTenantId: tenant._id,
        activeGenerationId: generationId,
        disabledAt: null,
      },
      $inc: { version: 1 },
    },
  );

  await Tenant.updateOne(
    { _id: tenant._id },
    {
      $set: {
        demoInstanceId: instance._id,
        demoEntryCustomerId: customer._id,
        demoEntrySchemeId: scheme._id,
        demoEntryPlanId: plan._id,
      },
      $inc: { version: 1 },
    },
  );

  console.log("\n=== Shazana demo link restored ===\n");
  console.log(`Tenant:        ${code} (live — isDemo stays false)`);
  console.log(`Demo instance: ${instance.publicId}`);
  console.log(`Generation:    ${generationId}`);
  console.log(`Showcase:      ${customer.name} → ${scheme.enrollmentNumber}`);
  console.log("\nOpen the existing demo share URL; it signs in as Flexi Amal automatically.\n");
}

main()
  .then(() => disconnectDatabase())
  .catch(async (error) => {
    console.error(error.message ?? error);
    await disconnectDatabase().catch(() => {});
    process.exit(1);
  });