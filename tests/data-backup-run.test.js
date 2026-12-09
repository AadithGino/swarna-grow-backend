import test from "node:test";
import assert from "node:assert/strict";
import { DataBackupRun, Tenant } from "../src/models/index.js";
import {
  enqueueDueDataBackups,
  isBackupDue,
  processDataBackupRun,
  publicBackupDetails,
  purgeExpiredDataBackups,
  RETENTION_DAYS,
  retentionTierFor,
  publicBackupDownload,
  requestManualDataBackup,
  revokeBackupLink,
} from "../src/services/data-backup/data-backup.service.js";
import { resetTestDb, seedCustomer, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";

const BASE = "https://admin.example.com";

test.before(async () => { await startTestDb(); });
test.after(async () => { await stopTestDb(); });
test.beforeEach(async () => { await resetTestDb(); });

async function seed({ frequency = "DAILY", recipients = ["owner@shop.in", "accounts@shop.in"] } = {}) {
  const { tenant, branch, user } = await seedTenantUser();
  await Tenant.updateOne({ _id: tenant._id }, {
    $set: { status: "ACTIVE", "settings.dataBackup": { enabled: true, recipients, frequency } },
  });
  await seedCustomer({ tenantId: tenant._id, branchId: branch._id, name: "Lakshmi" });
  return { tenant, user };
}

function recorder() {
  const sent = [];
  const send = async (message) => { sent.push(message); return { messageId: `m${sent.length}` }; };
  return { sent, send };
}

function codeFrom(message) {
  return message.text.match(/\/backup\/([A-Za-z0-9_-]+)/)[1];
}

test("weekly is Mondays and monthly is the 1st, in IST", () => {
  // 2026-12-07 is a Monday; 23:00 UTC Sunday 6 Dec is already Monday 04:30 IST.
  assert.equal(isBackupDue("WEEKLY", new Date("2026-12-06T23:00:00Z")), true);
  assert.equal(isBackupDue("WEEKLY", new Date("2026-12-08T00:00:00Z")), false);
  assert.equal(isBackupDue("MONTHLY", new Date("2026-11-30T23:30:00Z")), true);
  assert.equal(isBackupDue("MONTHLY", new Date("2026-12-02T00:00:00Z")), false);
  assert.equal(isBackupDue("DAILY", new Date()), true);
});

test("the 5 AM job makes one backup per jeweller per day and skips ones not due", async () => {
  const { tenant } = await seed();
  const weekly = await seedTenantUser({ mobile: "+919000000003" });
  await Tenant.updateOne({ _id: weekly.tenant._id }, {
    $set: { status: "ACTIVE", "settings.dataBackup": { enabled: true, recipients: ["w@shop.in"], frequency: "WEEKLY" } },
  });
  const tuesday = new Date("2026-12-07T23:30:00Z"); // Tue 8 Dec, 5:00 AM IST
  await enqueueDueDataBackups(tuesday);
  await enqueueDueDataBackups(tuesday);
  assert.equal(await DataBackupRun.countDocuments({ tenantId: tenant._id }), 1);
  assert.equal(await DataBackupRun.countDocuments({ tenantId: weekly.tenant._id }), 0);
});

test("a backup is stored and emailed as a link to the download page, never as an attachment", async () => {
  const { tenant } = await seed();
  await enqueueDueDataBackups(new Date("2026-12-07T23:30:00Z"));
  const run = await DataBackupRun.findOne({ tenantId: tenant._id }).lean();
  const { sent, send } = recorder();
  const result = await processDataBackupRun(run._id, { send, pageBaseUrl: BASE });
  assert.equal(result.outcome, "SENT");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].to, ["owner@shop.in", "accounts@shop.in"]);
  assert.equal(sent[0].attachments, undefined);
  assert.ok(sent[0].text.includes(`${BASE}/backup/`));
  assert.ok(sent[0].html.includes("Open download page"));
  assert.ok(sent[0].html.includes(`${BASE}/brand/swarna-grow-logo.png`));
  const stored = await DataBackupRun.findById(run._id).lean();
  assert.equal(stored.status, "SENT");
  assert.ok(stored.objectKey);
  assert.equal(stored.rowCounts.customers, 1);
  assert.equal(stored.expiresAt, undefined);
  // Only a hash of the code is kept.
  assert.notEqual(stored.linkTokenHash, codeFrom(sent[0]));
  assert.equal(JSON.stringify(stored).includes(codeFrom(sent[0])), false);
});

test("the page shows the backup and each download is logged; a turned-off link stops working", async () => {
  const { tenant, user } = await seed();
  const run = await requestManualDataBackup({ tenantId: tenant._id, requestedBy: user._id });
  const { sent, send } = recorder();
  await processDataBackupRun(run._id, { send, pageBaseUrl: BASE });
  const code = codeFrom(sent[0]);
  const details = await publicBackupDetails(code);
  assert.equal(details.shopName, tenant.name);
  assert.equal(details.kind, "ON_DEMAND");
  assert.equal(details.rowCounts.customers, 1);
  assert.ok(details.sizeBytes > 0);
  assert.equal(JSON.stringify(details).includes("owner@shop.in"), false);
  const download = await publicBackupDownload(code, { ip: "1.2.3.4", userAgent: "test" });
  assert.ok(download.url);
  const logged = await DataBackupRun.findById(run._id).lean();
  assert.equal(logged.downloadCount, 1);
  assert.equal(logged.downloads[0].ip, "1.2.3.4");
  await revokeBackupLink(tenant._id, run._id, user._id);
  await assert.rejects(publicBackupDetails(code), (err) => err.code === "BACKUP_LINK_UNAVAILABLE");
  await assert.rejects(publicBackupDownload(code), (err) => err.code === "BACKUP_LINK_UNAVAILABLE");
  await assert.rejects(publicBackupDetails("x".repeat(43)), (err) => err.code === "BACKUP_LINK_UNAVAILABLE");
});

test("a failed email retries with the stored file, and gives up after three tries", async () => {
  const { tenant, user } = await seed();
  const run = await requestManualDataBackup({ tenantId: tenant._id, requestedBy: user._id });
  const failing = async () => { throw Object.assign(new Error("SMTP down"), { code: "ECONNECTION" }); };
  await assert.rejects(processDataBackupRun(run._id, { send: failing, pageBaseUrl: BASE }));
  const first = await DataBackupRun.findById(run._id).lean();
  assert.equal(first.status, "READY");
  assert.equal(first.errorMessage, "SMTP down");
  await assert.rejects(processDataBackupRun(run._id, { send: failing, pageBaseUrl: BASE }));
  const second = await DataBackupRun.findById(run._id).lean();
  assert.equal(second.objectKey, first.objectKey);
  const third = await processDataBackupRun(run._id, { send: failing, pageBaseUrl: BASE });
  assert.equal(third.outcome, "FAILED");
  assert.equal((await DataBackupRun.findById(run._id).lean()).status, "FAILED");
});

test("send now needs an address and is limited to once an hour", async () => {
  const { tenant, user } = await seed({ recipients: [] });
  await assert.rejects(
    requestManualDataBackup({ tenantId: tenant._id, requestedBy: user._id }),
    (err) => err.code === "DATA_BACKUP_NO_RECIPIENTS",
  );
  await Tenant.updateOne({ _id: tenant._id }, { $set: { "settings.dataBackup.recipients": ["a@shop.in"] } });
  await requestManualDataBackup({ tenantId: tenant._id, requestedBy: user._id });
  await assert.rejects(
    requestManualDataBackup({ tenantId: tenant._id, requestedBy: user._id }),
    (err) => err.code === "DATA_BACKUP_TOO_SOON",
  );
});

test("without BACKUP_PAGE_BASE_URL the run fails clearly instead of emailing a broken link", async () => {
  const { tenant, user } = await seed();
  const run = await requestManualDataBackup({ tenantId: tenant._id, requestedBy: user._id });
  const { sent, send } = recorder();
  await assert.rejects(processDataBackupRun(run._id, { send, pageBaseUrl: "" }), (err) => err.code === "BACKUP_PAGE_URL_NOT_SET");
  assert.equal(sent.length, 0);
});

test("two workers cannot process the same backup at once", async () => {
  const { tenant, user } = await seed();
  const run = await requestManualDataBackup({ tenantId: tenant._id, requestedBy: user._id });
  const { sent, send } = recorder();
  const [a, b] = await Promise.all([
    processDataBackupRun(run._id, { send, pageBaseUrl: BASE }),
    processDataBackupRun(run._id, { send, pageBaseUrl: BASE }),
  ]);
  assert.deepEqual([a.outcome, b.outcome].sort(), ["BUSY", "SENT"]);
  assert.equal(sent.length, 1);
});

test("retention tier comes from the IST date: the 1st is monthly, Mondays weekly, send-now 30 days", () => {
  // 2026-12-01 is a Tuesday (the 1st), 2026-12-07 a Monday, 2026-12-08 a Tuesday.
  assert.equal(retentionTierFor({ trigger: "SCHEDULE", now: new Date("2026-11-30T23:30:00Z") }), "MONTHLY");
  assert.equal(retentionTierFor({ trigger: "SCHEDULE", now: new Date("2026-12-06T23:30:00Z") }), "WEEKLY");
  assert.equal(retentionTierFor({ trigger: "SCHEDULE", now: new Date("2026-12-07T23:30:00Z") }), "DAILY");
  // 1 June 2026 is a Monday: monthly wins.
  assert.equal(retentionTierFor({ trigger: "SCHEDULE", now: new Date("2026-05-31T23:30:00Z") }), "MONTHLY");
  assert.equal(retentionTierFor({ trigger: "MANUAL", now: new Date("2026-12-06T23:30:00Z") }), "MANUAL");
  assert.deepEqual({ ...RETENTION_DAYS }, { DAILY: 7, WEEKLY: 35, MONTHLY: 365, MANUAL: 30 });
});

test("a stored backup gets its keep-until date and the email says it", async () => {
  const { tenant } = await seed();
  const monday = new Date("2026-12-06T23:30:00Z");
  await enqueueDueDataBackups(monday);
  const run = await DataBackupRun.findOne({ tenantId: tenant._id }).lean();
  assert.equal(run.retentionTier, "WEEKLY");
  const { sent, send } = recorder();
  await processDataBackupRun(run._id, { send, pageBaseUrl: BASE, now: monday });
  const stored = await DataBackupRun.findById(run._id).lean();
  assert.equal(stored.deleteAfter.toISOString(), new Date(monday.getTime() + 35 * 86_400_000).toISOString());
  assert.match(sent[0].text, /kept until 11 Jan 2027/); // 5:00 AM IST 7 Dec + 35 days
});

test("the nightly cleanup removes only expired files and keeps the history row", async () => {
  const { tenant, user } = await seed();
  const run = await requestManualDataBackup({ tenantId: tenant._id, requestedBy: user._id });
  const { sent, send } = recorder();
  const start = new Date("2026-12-08T00:00:00Z");
  await processDataBackupRun(run._id, { send, pageBaseUrl: BASE, now: start });
  const code = codeFrom(sent[0]);

  const early = await purgeExpiredDataBackups(new Date(start.getTime() + 29 * 86_400_000));
  assert.equal(early.removed, 0);
  assert.ok((await publicBackupDetails(code)).keptUntil);

  const due = await purgeExpiredDataBackups(new Date(start.getTime() + 31 * 86_400_000));
  assert.equal(due.removed, 1);
  const row = await DataBackupRun.findById(run._id).lean();
  assert.ok(row.fileDeletedAt);
  assert.equal(row.objectKey, undefined);
  assert.equal(row.status, "SENT");
  await assert.rejects(publicBackupDetails(code), (err) => err.code === "BACKUP_REMOVED" && err.statusCode === 410);
  await assert.rejects(publicBackupDownload(code), (err) => err.code === "BACKUP_REMOVED");
  // Running again finds nothing more to do.
  assert.equal((await purgeExpiredDataBackups(new Date(start.getTime() + 40 * 86_400_000))).removed, 0);
});

test("a backup being worked on is never cleaned up mid-way", async () => {
  const { tenant } = await seed();
  const run = await DataBackupRun.create({
    tenantId: tenant._id,
    runKey: "manual:busy",
    trigger: "MANUAL",
    businessDate: "2026-12-08",
    objectKey: "busy.zip",
    deleteAfter: new Date("2026-01-01T00:00:00Z"),
    processingUntil: new Date(Date.now() + 60_000),
  });
  assert.equal((await purgeExpiredDataBackups(new Date())).removed, 0);
  assert.equal((await DataBackupRun.findById(run._id).lean()).objectKey, "busy.zip");
});
