import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createApp } from "../src/app.js";
import { AuditEvent, Tenant, Upload } from "../src/models/index.js";
import { createId } from "../src/lib/ids.js";
import { bearerFor, resetTestDb, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";
import { seedPlatformAdminToken } from "./helpers/platform-mutation-happy-paths.js";

const app = createApp();
test.before(async () => { await startTestDb(); });
test.after(async () => { await stopTestDb(); });
test.beforeEach(async () => { await resetTestDb(); });

let idem = 0;
const key = () => `cb-${Date.now()}-${idem += 1}`;

async function seed() {
  const { tenant, user } = await seedTenantUser();
  const logo = await Upload.create({
    _id: createId("upl"),
    tenantId: tenant._id,
    purpose: "TENANT_LOGO",
    objectKey: `${tenant._id}/logo.png`,
    status: "COMPLETED",
    contentType: "image/png",
    fileName: "logo.png",
    sizeBytes: 1200,
    uploadedBy: user._id,
  }).catch(async () => {
    const id = createId("upl");
    await Upload.collection.insertOne({ _id: id, tenantId: tenant._id, purpose: "TENANT_LOGO", objectKey: `${tenant._id}/logo.png`, status: "COMPLETED" });
    return { _id: id };
  });
  await Tenant.updateOne(
    { _id: tenant._id },
    { $set: { "branding.displayName": "Ponnu Jewellers", "branding.primaryColor": "#1f4e79", "branding.accentColor": "#e0a526", "branding.logoUploadId": logo._id } },
  );
  const platform = await seedPlatformAdminToken(app);
  return { tenant, staff: bearerFor(user), platform: typeof platform === "string" ? platform : platform.token };
}

const theme = (token) => request(app).get("/api/v1/admin/branding/theme").set("authorization", `Bearer ${token}`);
const toggle = (token, tenantId, enabled) =>
  request(app)
    .put(`/api/v1/platform/tenants/${tenantId}/custom-branding`)
    .set("authorization", `Bearer ${token}`)
    .set("x-idempotency-key", key())
    .send({ enabled });

test("off by default: the admin panel keeps the Swarna Grow look", async () => {
  const { tenant, staff, platform } = await seed();
  const res = await theme(staff);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, { enabled: false });
  const detail = await request(app).get(`/api/v1/platform/tenants/${tenant._id}`).set("authorization", `Bearer ${platform}`);
  assert.equal(detail.body.data.customBranding.enabled, false);
  assert.equal(detail.body.data.customBranding.hasLogo, true);
  assert.equal(detail.body.data.customBranding.displayName, "Ponnu Jewellers");
});

test("platform turns it on: staff get the shop's logo, colours and name; turning off reverts", async () => {
  const { tenant, staff, platform } = await seed();
  const on = await toggle(platform, tenant._id, true);
  assert.equal(on.status, 200);
  assert.equal(on.body.data.enabled, true);

  const res = await theme(staff);
  assert.equal(res.body.data.enabled, true);
  assert.equal(res.body.data.displayName, "Ponnu Jewellers");
  assert.equal(res.body.data.primaryColor, "#1f4e79");
  assert.equal(res.body.data.accentColor, "#e0a526");
  assert.ok(res.body.data.logoUrl, "a signed logo link");
  assert.ok(res.body.data.revision >= 2, "revision bumps so cached themes refresh");

  const audit = await AuditEvent.findOne({ action: "PLATFORM_TENANT_CUSTOM_BRANDING_ENABLED", entityId: tenant._id }).lean();
  assert.ok(audit, "the change is audited");

  await toggle(platform, tenant._id, false);
  assert.deepEqual((await theme(staff)).body.data, { enabled: false });
});

test("bad colours fall back to the defaults, and a missing logo is just null", async () => {
  const { tenant, staff, platform } = await seed();
  await Tenant.updateOne({ _id: tenant._id }, { $set: { "branding.primaryColor": "red", "branding.logoUploadId": null } });
  await toggle(platform, tenant._id, true);
  const res = await theme(staff);
  assert.equal(res.body.data.primaryColor, "#730321");
  assert.equal(res.body.data.logoUrl, null);
});

test("only the platform can switch it: jewellers can't, and bad input is refused", async () => {
  const { tenant, staff, platform } = await seed();
  assert.ok([401, 403].includes((await toggle(staff, tenant._id, true)).status));
  assert.equal((await toggle(platform, tenant._id, "yes")).status, 400);
  await request(app)
    .patch("/api/v1/admin/settings/branding")
    .set("authorization", `Bearer ${staff}`)
    .set("x-idempotency-key", key())
    .send({ customBranding: { enabled: true } });
  const row = await Tenant.findById(tenant._id).select("customBranding").lean();
  assert.equal(Boolean(row.customBranding?.enabled), false);
});
