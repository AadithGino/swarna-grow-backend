/**
 * Clone an existing READY demo instance → new public link (same active tenant + branding).
 * Does not provision a new tenant clone — use when live tenant (e.g. SHAZANAGOLDD) already has data.
 *
 *   SOURCE_PUBLIC_ID=kxRh69xDi0S2hsZZfzXG_Q npm run copy:demo-instance
 *   TENANT_CODE=SHAZANAGOLDD npm run copy:demo-instance
 */
import dayjs from "dayjs";
import process from "node:process";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { DemoInstanceStatus, SchemePlanStatus } from "../src/constants/enums.js";
import { createId } from "../src/lib/ids.js";
import { randomToken, seal, sha256 } from "../src/lib/crypto.js";
import { demoExpiryPolicy } from "../src/lib/demo-policy.js";
import { DemoInstance, SchemePlan, Tenant } from "../src/models/index.js";
import { seedShazanaFlexDemoShowcase } from "./lib/shazana-flex-demo-showcase.js";

const PORTAL_BASE = (process.env.DEMO_PORTAL_BASE_URL ?? "https://www.swarnagrow.com").replace(/\/$/, "");

async function resolveSource() {
  const publicId = process.env.SOURCE_PUBLIC_ID?.trim();
  if (publicId) {
    const row = await DemoInstance.findOne({ publicId }).lean();
    if (!row) throw new Error(`Demo instance publicId ${publicId} not found.`);
    return row;
  }
  const code = (process.env.TENANT_CODE ?? "SHAZANAGOLDD").trim().toUpperCase();
  const tenant = await Tenant.findOne({ code }).lean();
  if (!tenant) throw new Error(`Tenant ${code} not found.`);
  const byTenant =
    (tenant.demoInstanceId
      ? await DemoInstance.findById(tenant.demoInstanceId).lean()
      : null) ??
    (await DemoInstance.findOne({
      activeTenantId: tenant._id,
      status: DemoInstanceStatus.READY,
    })
      .sort({ updatedAt: -1 })
      .lean());
  if (!byTenant) throw new Error(`No demo instance for tenant ${code}.`);
  return byTenant;
}

async function main() {
  await connectDatabase();
  const source = await resolveSource();
  if (!source.activeTenantId) {
    throw new Error("Source instance has no activeTenantId — finish provisioning first.");
  }

  const secret = randomToken(24);
  const hash = sha256(secret);
  const policy = demoExpiryPolicy();
  const expiresAt = dayjs()
    .add(Number(process.env.DEMO_EXPIRY_DAYS) || policy.maxDays, "day")
    .toDate();

  const copy = await DemoInstance.create({
    _id: createId("dins"),
    publicId: randomToken(16),
    prospectName: `${source.prospectName} (copy)`.replace(/ \(copy\)( \(copy\))+/g, " (copy)"),
    prospectContactMobile: source.prospectContactMobile ?? null,
    branding: source.branding ?? {},
    templateVersionId: source.templateVersionId,
    activeTenantId: source.activeTenantId,
    activeGenerationId: createId("dgen"),
    status: DemoInstanceStatus.READY,
    expiresAt,
    createdBy: source.createdBy,
    linkSecretHash: hash,
    sealedLinkSecret: seal(secret),
    disabledAt: null,
  });

  const tenant = await Tenant.findOne({ _id: source.activeTenantId });
  const flexPlan = await SchemePlan.findOne({
    tenantId: source.activeTenantId,
    code: "FLEXI11",
    status: SchemePlanStatus.ACTIVE,
  }).lean();

  if (tenant?.code === "SHAZANAGOLDD" && flexPlan) {
    await seedShazanaFlexDemoShowcase(tenant._id, flexPlan._id);
  }

  await Tenant.updateOne(
    { _id: source.activeTenantId },
    { $set: { demoInstanceId: copy._id }, $inc: { version: 1 } },
  );

  const url = `${PORTAL_BASE}/demo/${copy.publicId}?s=${encodeURIComponent(secret)}`;
  console.log("\n=== New demo share link (copy) ===\n");
  console.log(`Source:      ${source.publicId} (${source.prospectName})`);
  console.log(`New:         ${copy.publicId}`);
  console.log(`Tenant:      ${tenant?.code ?? source.activeTenantId}`);
  console.log(`Expires:     ${expiresAt.toISOString().slice(0, 10)}`);
  console.log(`\nOpen:\n${url}\n`);
}

main()
  .then(() => disconnectDatabase())
  .catch(async (err) => {
    console.error(err.message ?? err);
    await disconnectDatabase().catch(() => {});
    process.exit(1);
  });