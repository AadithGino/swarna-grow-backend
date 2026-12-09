/**
 * End to end through the same entry points production uses: the scheduler job at 5 AM, the
 * `backups` worker, the email, the public download page, and the 2:30 AM maintenance cleanup.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { DataBackupRun, DataBackupRunStatus, Tenant } from "../src/models/index.js";
import { capturedMails, clearCapturedMails } from "../src/integrations/mailer.js";
import { processDataBackup, processMaintenance, processScheduler } from "../src/workers/processors.js";
import {
  processDataBackupRun,
  publicBackupDetails,
  publicBackupDownload,
} from "../src/services/data-backup/data-backup.service.js";
import { resetTestDb, seedCustomer, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";

const PAGE = "https://admin.example.com";

test.before(async () => { await startTestDb(); });
test.after(async () => { await stopTestDb(); });
test.beforeEach(async () => {
  await resetTestDb();
  clearCapturedMails();
});

async function seedShop() {
  const { tenant, branch } = await seedTenantUser();
  await Tenant.updateOne({ _id: tenant._id }, {
    $set: { status: "ACTIVE", "settings.dataBackup": { enabled: true, recipients: ["owner@shop.in"], frequency: "DAILY" } },
  });
  await seedCustomer({ tenantId: tenant._id, branchId: branch._id, name: "Lakshmi" });
  return tenant;
}

test("5 AM job → backups worker → email link → download page → nightly cleanup", async () => {
  const tenant = await seedShop();

  // 1. Scheduler job (registered by `npm run scheduler`) creates the day's run.
  const enqueued = await processScheduler({ name: "data-backup-enqueue", data: {} });
  assert.equal(enqueued.checked, 1);
  const run = await DataBackupRun.findOne({ tenantId: tenant._id }).lean();
  assert.equal(run.status, DataBackupRunStatus.QUEUED);

  // A second tick the same day must not make another run.
  await processScheduler({ name: "data-backup-enqueue", data: {} });
  assert.equal(await DataBackupRun.countDocuments({ tenantId: tenant._id }), 1);

  // 2. The `backups` worker builds and stores it. (The test server has no BACKUP_PAGE_BASE_URL,
  //    so the email step fails and BullMQ would retry: the file is kept and the run shows Ready.)
  await assert.rejects(() => processDataBackup({ data: { runId: run._id } }), (error) => error.code === "BACKUP_PAGE_URL_NOT_SET");
  const stored = await DataBackupRun.findById(run._id).lean();
  assert.ok(stored.objectKey, "file stored");
  assert.equal(stored.status, DataBackupRunStatus.READY);
  assert.ok(stored.deleteAfter > new Date(), "has a keep-until date");
  assert.equal(capturedMails().length, 0);

  // The retry reuses the stored file and emails it.
  const result = await processDataBackupRun(run._id, { pageBaseUrl: PAGE });
  assert.equal(result.outcome, DataBackupRunStatus.SENT);
  assert.equal((await DataBackupRun.findById(run._id).lean()).objectKey, stored.objectKey, "not rebuilt");

  // 3. One email to the address in Settings, with a link to the page (no attachment).
  const mails = capturedMails();
  assert.equal(mails.length, 1);
  assert.deepEqual([mails[0].to].flat(), ["owner@shop.in"]);
  assert.equal((mails[0].attachments ?? []).length, 0);
  const code = mails[0].text.match(/https:\/\/admin\.example\.com\/backup\/([A-Za-z0-9_-]+)/)?.[1];
  assert.ok(code, "email has the download page link");

  // 4. The public page and Download button work from that link.
  const details = await publicBackupDetails(code);
  assert.equal(details.rowCounts.customers, 1);
  const download = await publicBackupDownload(code, { ip: "1.2.3.4" });
  assert.ok(download.url);

  // 5. Rerunning the worker job (a retry after success) sends nothing more.
  await processDataBackup({ data: { runId: run._id } });
  assert.equal(capturedMails().length, 1);

  // 6. Past its keep period, the 2:30 AM maintenance job deletes the file; the page says removed.
  await DataBackupRun.updateOne({ _id: run._id }, { $set: { deleteAfter: new Date(Date.now() - 60_000) } });
  await processMaintenance({ name: "export-artifact-cleanup", data: {} });
  const removed = await DataBackupRun.findById(run._id).lean();
  assert.ok(removed.fileDeletedAt);
  assert.equal(removed.objectKey, undefined);
  await assert.rejects(() => publicBackupDetails(code), (error) => error.code === "BACKUP_REMOVED");
});

test("a build that fails before the file exists waits as Queued, not Ready", async () => {
  const tenant = await seedShop();
  await processScheduler({ name: "data-backup-enqueue", data: {} });
  const run = await DataBackupRun.findOne({ tenantId: tenant._id }).lean();
  // Make the build fail on the first attempt (tenant missing at build time).
  const original = Tenant.findById.bind(Tenant);
  let calls = 0;
  Tenant.findById = (...args) => (calls++ === 0 ? { select: () => ({ lean: async () => null }) } : original(...args));
  try {
    await assert.rejects(() => processDataBackupRun(run._id, { pageBaseUrl: PAGE }));
  } finally {
    Tenant.findById = original;
  }
  const waiting = await DataBackupRun.findById(run._id).lean();
  assert.equal(waiting.status, DataBackupRunStatus.QUEUED);
  assert.equal(waiting.objectKey, undefined);

  // The retry then succeeds normally.
  const retry = await processDataBackupRun(run._id, { pageBaseUrl: PAGE });
  assert.equal(retry.outcome, DataBackupRunStatus.SENT);
});
