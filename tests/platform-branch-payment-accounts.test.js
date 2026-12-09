import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { AuditEvent, Tenant } from "../src/models/index.js";
import { unsealPhonePeSecret } from "../src/integrations/phonepe.provider.js";
import { platformRequest, seedPlatformAdminToken, seedTenantContext } from "./helpers/platform-mutation-happy-paths.js";
import { resetTestDb, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";

const app = createApp();

test.before(async () => { await startTestDb(); });
test.after(async () => { await stopTestDb(); });
test.beforeEach(async () => { await resetTestDb(); });

const newMerchant = (clientId = "branch-client-1") => ({
  clientId,
  clientSecret: "branch-secret-1",
  clientVersion: 1,
  webhookUsername: "bhook",
  webhookPassword: "bpass1",
  environment: "SANDBOX",
});

async function setup() {
  const token = await seedPlatformAdminToken(app);
  const { tenant, branch } = await seedTenantContext();
  const base = `/api/v1/platform/tenants/${tenant._id}/integrations/payment-gateway/branches/${branch._id}`;
  return { token, tenant, branch, base };
}

async function storedRows(tenantId) {
  const row = await Tenant.findById(tenantId).select("+integrationSecrets").lean();
  return row.integrationSecrets?.phonepeBranchAccounts ?? [];
}

test("saving a branch merchant verifies it, keeps it off, and never returns secrets", async () => {
  const { token, tenant, base } = await setup();
  const res = await platformRequest(app, token, "PUT", base, { body: newMerchant() });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.status, "READY");
  assert.equal(res.body.data.takesNewPayments, false);
  assert.equal(res.body.data.verification.verified, true);
  assert.equal(JSON.stringify(res.body).includes("branch-secret-1"), false);
  const [row] = await storedRows(tenant._id);
  assert.notEqual(row.clientSecret, "branch-secret-1");
  assert.equal(unsealPhonePeSecret(row.clientSecret), "branch-secret-1");
  assert.ok(row.accountId);
  const audit = await AuditEvent.findOne({ action: "PLATFORM_BRANCH_PAYMENT_GATEWAY_ADDED" }).lean();
  assert.ok(audit);
  assert.equal(JSON.stringify(audit).includes("branch-secret-1"), false);
});

test("switching on and pausing, shown in the tenant detail", async () => {
  const { token, tenant, branch, base } = await setup();
  await platformRequest(app, token, "PUT", base, { body: newMerchant() });
  const on = await platformRequest(app, token, "PATCH", base, { body: { active: true } });
  assert.equal(on.body.data.status, "ACTIVE");
  assert.equal(on.body.data.takesNewPayments, true);
  const detail = await platformRequest(app, token, "GET", `/api/v1/platform/tenants/${tenant._id}`, { idempotencyKey: null });
  const accounts = detail.body.data.integrations.branchPaymentAccounts;
  const mine = accounts.find((row) => row.branchId === branch._id);
  assert.equal(mine.status, "ACTIVE");
  assert.equal(accounts.filter((row) => row.status === "USES_MAIN").length, accounts.length - 1);
  const off = await platformRequest(app, token, "PATCH", base, { body: { active: false } });
  assert.equal(off.body.data.status, "PAUSED");
  assert.equal(off.body.data.takesNewPayments, false);
});

test("an unverified account cannot be switched on", async () => {
  const { token, tenant, base } = await setup();
  await platformRequest(app, token, "PUT", base, { body: newMerchant() });
  await Tenant.updateOne(
    { _id: tenant._id },
    { $set: { "integrationSecrets.phonepeBranchAccounts.0.verificationStatus": "FAILED" } },
  );
  const res = await platformRequest(app, token, "PATCH", base, { body: { active: true } });
  assert.equal(res.status, 422);
  assert.equal(res.body.error.code, "BRANCH_PAYMENT_ACCOUNT_NOT_VERIFIED");
});

test("a new client id retires the old merchant instead of overwriting it", async () => {
  const { token, tenant, base } = await setup();
  await platformRequest(app, token, "PUT", base, { body: newMerchant("branch-client-1") });
  await platformRequest(app, token, "PATCH", base, { body: { active: true } });
  const [first] = await storedRows(tenant._id);
  const res = await platformRequest(app, token, "PUT", base, { body: newMerchant("branch-client-2") });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.previousAccounts, 1);
  assert.equal(res.body.data.takesNewPayments, false);
  const rows = await storedRows(tenant._id);
  assert.equal(rows.length, 2);
  const old = rows.find((row) => row.accountId === first.accountId);
  assert.ok(old.retiredAt);
  assert.equal(old.clientId, "branch-client-1");
  assert.equal(rows.find((row) => !row.retiredAt).clientId, "branch-client-2");
});

test("rotating the secret of the same merchant keeps the account and stays on", async () => {
  const { token, tenant, base } = await setup();
  await platformRequest(app, token, "PUT", base, { body: newMerchant() });
  await platformRequest(app, token, "PATCH", base, { body: { active: true } });
  const [first] = await storedRows(tenant._id);
  const res = await platformRequest(app, token, "PUT", base, { body: { clientId: "branch-client-1", clientSecret: "rotated-secret-9" } });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.status, "ACTIVE");
  const rows = await storedRows(tenant._id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].accountId, first.accountId);
  assert.equal(unsealPhonePeSecret(rows[0].clientSecret), "rotated-secret-9");
  assert.equal(rows[0].credentialVersion, 2);
});

test("a new merchant needs its secret and webhook login", async () => {
  const { token, base } = await setup();
  const res = await platformRequest(app, token, "PUT", base, { body: { clientId: "branch-client-1" } });
  assert.equal(res.status, 400);
  const fields = res.body.error.details.map((row) => row.field).sort();
  assert.deepEqual(fields, ["clientSecret", "webhookPassword", "webhookUsername"]);
});

test("a branch of another jeweller is not found", async () => {
  const { token, tenant } = await setup();
  const other = await seedTenantUser({ tenantCode: "OTHER1" });
  const res = await platformRequest(
    app,
    token,
    "PUT",
    `/api/v1/platform/tenants/${tenant._id}/integrations/payment-gateway/branches/${other.branch._id}`,
    { body: newMerchant() },
  );
  assert.equal(res.status, 404);
});
