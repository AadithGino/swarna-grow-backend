import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createApp } from "../src/app.js";
import { AuditEvent, DataBackupRun, Session, Tenant, User } from "../src/models/index.js";
import { createId } from "../src/lib/ids.js";
import { ROLE_PERMISSIONS } from "../src/constants/permissions.js";
import { processDataBackupRun, purgeExpiredDataBackups } from "../src/services/data-backup/data-backup.service.js";
import { bearerFor, resetTestDb, seedCustomer, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";

const app = createApp();

test.before(async () => { await startTestDb(); });
test.after(async () => { await stopTestDb(); });
test.beforeEach(async () => { await resetTestDb(); });

let key = 0;
const idem = () => `backup-test-${Date.now()}-${(key += 1)}`;

async function seed() {
  const { tenant, branch, user } = await seedTenantUser();
  await Tenant.updateOne({ _id: tenant._id }, { $set: { status: "ACTIVE" } });
  await seedCustomer({ tenantId: tenant._id, branchId: branch._id });
  return { tenant, branch, user, token: bearerFor(user) };
}

function put(token, body) {
  return request(app).put("/api/v1/admin/settings/data-backup").set("authorization", `Bearer ${token}`).set("x-idempotency-key", idem()).send(body);
}

test("owner saves addresses and frequency; it is audited", async () => {
  const { token } = await seed();
  const res = await put(token, { enabled: true, recipients: ["Owner@Shop.in", "owner@shop.in", "ca@firm.in"], frequency: "WEEKLY" });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data.settings.recipients, ["owner@shop.in", "ca@firm.in"]);
  assert.equal(res.body.data.settings.frequency, "WEEKLY");
  assert.equal(res.body.data.settings.enabled, true);
  assert.equal(typeof res.body.data.emailReady, "boolean");
  assert.ok(await AuditEvent.findOne({ action: "DATA_BACKUP_SETTINGS_UPDATED" }).lean());
  const got = await request(app).get("/api/v1/admin/settings/data-backup").set("authorization", `Bearer ${token}`);
  assert.equal(got.body.data.settings.frequency, "WEEKLY");
});

test("switching on needs an address, at most five, valid emails", async () => {
  const { token } = await seed();
  assert.equal((await put(token, { enabled: true, recipients: [], frequency: "DAILY" })).status, 400);
  assert.equal((await put(token, { enabled: true, recipients: ["a@b.in", "c@d.in", "e@f.in", "g@h.in", "i@j.in", "k@l.in"], frequency: "DAILY" })).status, 400);
  assert.equal((await put(token, { enabled: true, recipients: ["not-an-email"], frequency: "DAILY" })).status, 400);
  assert.equal((await put(token, { enabled: false, recipients: [], frequency: "DAILY" })).status, 200);
});

test("a branch manager can see backups but not change or download them", async () => {
  const { tenant, branch } = await seed();
  const managerUser = await User.create({
    _id: createId("user"),
    type: "TENANT_USER",
    tenantId: tenant._id,
    branchId: branch._id,
    role: "BRANCH_MANAGER",
    name: "Manager",
    mobile: "+919111111111",
    status: "ACTIVE",
    permissions: ROLE_PERMISSIONS.BRANCH_MANAGER,
  });
  const session = await Session.create({
    _id: createId("session"),
    userId: managerUser._id,
    tenantId: tenant._id,
    deviceId: "test-device",
    familyId: createId("family"),
    refreshTokenHash: createId("refresh"),
    platform: "web",
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  managerUser.$locals.testSessionId = session._id;
  const manager = bearerFor(managerUser);
  const view = await request(app).get("/api/v1/admin/settings/data-backup").set("authorization", `Bearer ${manager}`);
  assert.equal(view.status, 200);
  assert.equal((await put(manager, { enabled: false, recipients: [], frequency: "DAILY" })).status, 403);
  const now = await request(app).post("/api/v1/admin/settings/data-backup/run-now").set("authorization", `Bearer ${manager}`).set("x-idempotency-key", idem()).send({});
  assert.equal(now.status, 403);
});

test("send now, download from Settings, turn the link off, and the public page", async () => {
  const { tenant, token } = await seed();
  await put(token, { enabled: true, recipients: ["owner@shop.in"], frequency: "DAILY" });
  const now = await request(app).post("/api/v1/admin/settings/data-backup/run-now").set("authorization", `Bearer ${token}`).set("x-idempotency-key", idem()).send({});
  assert.equal(now.status, 202);
  const runId = now.body.data.runId;
  const sent = [];
  await processDataBackupRun(runId, { send: async (m) => { sent.push(m); return { messageId: "x" }; }, pageBaseUrl: "https://admin.example.com" });
  const code = sent[0].text.match(/\/backup\/([A-Za-z0-9_-]+)/)[1];

  const page = await request(app).get(`/api/v1/public/backups/${code}`);
  assert.equal(page.status, 200);
  assert.equal(page.headers["cache-control"], "no-store");
  assert.equal(page.body.data.shopName, tenant.name);
  const file = await request(app).post(`/api/v1/public/backups/${code}/download`).send({});
  assert.equal(file.status, 200);
  assert.ok(file.body.data.url);

  const runs = await request(app).get("/api/v1/admin/settings/data-backup/runs").set("authorization", `Bearer ${token}`);
  const row = runs.body.data.find((item) => item.id === runId);
  assert.equal(row.status, "SENT");
  assert.equal(row.downloadCount, 1);
  assert.equal(row.linkActive, true);
  assert.equal(JSON.stringify(runs.body).includes("objectKey"), false);
  assert.equal(JSON.stringify(runs.body).includes("linkTokenHash"), false);

  const adminFile = await request(app).post(`/api/v1/admin/settings/data-backup/runs/${runId}/download`).set("authorization", `Bearer ${token}`).send({});
  assert.equal(adminFile.status, 200);
  assert.ok(adminFile.body.data.url);

  const off = await request(app).post(`/api/v1/admin/settings/data-backup/runs/${runId}/revoke-link`).set("authorization", `Bearer ${token}`).set("x-idempotency-key", idem()).send({});
  assert.equal(off.status, 200);
  assert.equal(off.body.data.linkActive, false);
  assert.equal((await request(app).get(`/api/v1/public/backups/${code}`)).status, 404);
  assert.equal((await request(app).post(`/api/v1/public/backups/${code}/download`).send({})).status, 404);
});

test("another jeweller's backup cannot be downloaded or switched off", async () => {
  const { token } = await seed();
  const other = await seedTenantUser({ mobile: "+919000000004" });
  const run = await DataBackupRun.create({ tenantId: other.tenant._id, runKey: "manual:x", trigger: "MANUAL", businessDate: "2026-12-08", objectKey: "k", fileName: "f.zip" });
  assert.equal((await request(app).post(`/api/v1/admin/settings/data-backup/runs/${run._id}/download`).set("authorization", `Bearer ${token}`).send({})).status, 404);
  assert.equal((await request(app).post(`/api/v1/admin/settings/data-backup/runs/${run._id}/revoke-link`).set("authorization", `Bearer ${token}`).set("x-idempotency-key", idem()).send({})).status, 404);
});

test("malformed link codes are rejected before any lookup", async () => {
  assert.equal((await request(app).get("/api/v1/public/backups/short")).status, 400);
  assert.equal((await request(app).get(`/api/v1/public/backups/${"a".repeat(43)}`)).status, 404);
});

test("after cleanup the page and Settings show the backup as removed, with the date", async () => {
  const { token } = await seed();
  await put(token, { enabled: true, recipients: ["owner@shop.in"], frequency: "DAILY" });
  const now = await request(app).post("/api/v1/admin/settings/data-backup/run-now").set("authorization", `Bearer ${token}`).set("x-idempotency-key", idem()).send({});
  const runId = now.body.data.runId;
  const sent = [];
  const start = new Date("2026-12-08T00:00:00Z");
  await processDataBackupRun(runId, { send: async (m) => { sent.push(m); return { messageId: "x" }; }, pageBaseUrl: "https://admin.example.com", now: start });
  const code = sent[0].text.match(/\/backup\/([A-Za-z0-9_-]+)/)[1];

  const before = await request(app).get("/api/v1/admin/settings/data-backup/runs").set("authorization", `Bearer ${token}`);
  const row = before.body.data.find((item) => item.id === runId);
  assert.equal(row.retentionTier, "MANUAL");
  assert.ok(row.keptUntil);
  assert.equal(row.removedAt, null);

  await purgeExpiredDataBackups(new Date(start.getTime() + 31 * 86_400_000));
  const page = await request(app).get(`/api/v1/public/backups/${code}`);
  assert.equal(page.status, 410);
  assert.equal(page.body.error.code, "BACKUP_REMOVED");
  assert.ok(page.body.error.details.removedAt);
  assert.equal(page.body.error.details.businessDate, "2026-12-08");
  const after = await request(app).get("/api/v1/admin/settings/data-backup/runs").set("authorization", `Bearer ${token}`);
  const removed = after.body.data.find((item) => item.id === runId);
  assert.ok(removed.removedAt);
  assert.equal(removed.downloadable, false);
  const file = await request(app).post(`/api/v1/admin/settings/data-backup/runs/${runId}/download`).set("authorization", `Bearer ${token}`).send({});
  assert.equal(file.status, 410);
});
