/**
 * Emailed data backups.
 *
 * 5:00 AM IST: `enqueueDueDataBackups` creates one run per due jeweller (once per IST day, keyed by
 * runKey) and queues it on the `backups` queue. `processDataBackupRun` builds the zip, stores it
 * privately in S3 and emails a link to the public download page: <BACKUP_PAGE_BASE_URL>/backup/<code>.
 *
 * Retention (tiered, by IST date): monthly (the 1st) 365 days, weekly (Mondays) 35 days, daily 7 days,
 * "send now" 30 days. The nightly cleanup deletes expired files; S3 lifecycle rules on the
 * `swarna-retention` tag are a backstop (scripts/apply-s3-backup-lifecycle.js).
 *
 * Only a SHA-256 of the link code is stored, the bucket stays private, and every Download click gets
 * a fresh 15-minute signed URL. Settings can turn a link off. Failures retry (3 attempts).
 */
import crypto from "node:crypto";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { createId } from "../../lib/ids.js";
import { AppError } from "../../lib/app-error.js";
import { prefixStorageObjectKey, storageProvider } from "../../integrations/storage.provider.js";
import { sendMail } from "../../integrations/mailer.js";
import { getQueue } from "../../queues/index.js";
import { DataBackupRetentionTier, DataBackupRun, DataBackupRunStatus, DataBackupTrigger, Tenant } from "../../models/index.js";
import { buildTenantBackup, istDate, removeWorkDir } from "./build-backup.js";

export const DATA_BACKUP_MAX_ATTEMPTS = 3;
export const RETENTION_DAYS = Object.freeze({ DAILY: 7, WEEKLY: 35, MONTHLY: 365, MANUAL: 30 });

/** Monthly if made on the 1st, weekly if on a Monday, else daily (IST). "Send now" is MANUAL. */
export function retentionTierFor({ trigger, now = new Date() }) {
  if (trigger === DataBackupTrigger.MANUAL) return DataBackupRetentionTier.MANUAL;
  const ist = new Date(now.getTime() + 5.5 * 3_600_000);
  if (ist.getUTCDate() === 1) return DataBackupRetentionTier.MONTHLY;
  if (ist.getUTCDay() === 1) return DataBackupRetentionTier.WEEKLY;
  return DataBackupRetentionTier.DAILY;
}

export function deleteAfterFor(tier, storedAt = new Date()) {
  return new Date(storedAt.getTime() + (RETENTION_DAYS[tier] ?? RETENTION_DAYS.DAILY) * 86_400_000);
}
export const DATA_BACKUP_MAX_RECIPIENTS = 5;

export function hashBackupLinkCode(code) {
  return crypto.createHash("sha256").update(String(code)).digest("hex");
}

/** Weekly backups go out on Mondays, monthly on the 1st, both judged in IST. */
export function isBackupDue(frequency, now = new Date()) {
  const ist = new Date(now.getTime() + 5.5 * 3_600_000);
  if (frequency === "WEEKLY") return ist.getUTCDay() === 1;
  if (frequency === "MONTHLY") return ist.getUTCDate() === 1;
  return true;
}

export function backupSettingsOf(tenant) {
  const raw = tenant?.settings?.dataBackup ?? {};
  return {
    enabled: Boolean(raw.enabled),
    recipients: Array.isArray(raw.recipients) ? raw.recipients : [],
    frequency: raw.frequency ?? "DAILY",
    updatedAt: raw.updatedAt ?? null,
    updatedBy: raw.updatedBy ?? null,
  };
}

function queueRun(runId) {
  return getQueue("backups")?.add(
    "data-backup",
    { runId },
    { jobId: `data-backup-${runId}`, attempts: DATA_BACKUP_MAX_ATTEMPTS, backoff: { type: "exponential", delay: 60_000 } },
  );
}

async function createRun({ tenant, trigger, requestedBy, now, runKey }) {
  const settings = backupSettingsOf(tenant);
  try {
    const run = await DataBackupRun.create({
      _id: createId("dbk"),
      tenantId: tenant._id,
      runKey,
      trigger,
      frequency: settings.frequency,
      businessDate: istDate(now),
      status: DataBackupRunStatus.QUEUED,
      requestedBy,
      recipients: settings.recipients,
      retentionTier: retentionTierFor({ trigger, now }),
    });
    return { run: run.toObject(), created: true };
  } catch (error) {
    if (error?.code !== 11000) throw error;
    return { run: await DataBackupRun.findOne({ tenantId: tenant._id, runKey }).lean(), created: false };
  }
}

/** Daily 5 AM job: one queued run per due jeweller. Safe to run more than once a day. */
export async function enqueueDueDataBackups(now = new Date()) {
  const tenants = await Tenant.find({
    "settings.dataBackup.enabled": true,
    "settings.dataBackup.recipients.0": { $exists: true },
    status: { $in: ["ACTIVE", "PENDING_SETUP"] },
    isDemo: { $ne: true },
  }).select("_id name code settings").lean();
  let queued = 0;
  for (const tenant of tenants) {
    if (!isBackupDue(backupSettingsOf(tenant).frequency, now)) continue;
    const { run, created } = await createRun({
      tenant,
      trigger: DataBackupTrigger.SCHEDULE,
      requestedBy: "scheduler",
      now,
      runKey: `schedule:${istDate(now)}`,
    });
    if (created || run?.status === DataBackupRunStatus.QUEUED) {
      await queueRun(run._id);
      queued += 1;
    }
  }
  return { checked: tenants.length, queued };
}

/** "Send a backup now" from Settings. At most one per hour per jeweller. */
export async function requestManualDataBackup({ tenantId, requestedBy, now = new Date() }) {
  const tenant = await Tenant.findById(tenantId).select("_id name code settings").lean();
  if (!backupSettingsOf(tenant).recipients.length) {
    throw new AppError("DATA_BACKUP_NO_RECIPIENTS", "Add at least one email address before sending a backup.", 422);
  }
  const recent = await DataBackupRun.findOne({
    tenantId,
    trigger: DataBackupTrigger.MANUAL,
    createdAt: { $gte: new Date(now.getTime() - 60 * 60_000) },
  }).lean();
  if (recent) {
    throw new AppError("DATA_BACKUP_TOO_SOON", "A backup was requested in the last hour. Please try again later.", 429);
  }
  const { run } = await createRun({
    tenant,
    trigger: DataBackupTrigger.MANUAL,
    requestedBy,
    now,
    runKey: `manual:${createId("dbk")}`,
  });
  const queued = await queueRun(run._id);
  // No Redis (local dev): build in the background so the request returns straight away.
  if (!queued && env.NODE_ENV !== "test") setTimeout(() => processDataBackupRun(run._id).catch(() => {}), 0);
  return run;
}

function sizeLabel(bytes) {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function displayDate(businessDate) {
  return new Date(`${businessDate}T00:00:00+05:30`).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
}

export function backupPageUrl(code, baseUrl = env.BACKUP_PAGE_BASE_URL) {
  const base = String(baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!base) {
    throw new AppError("BACKUP_PAGE_URL_NOT_SET", "BACKUP_PAGE_BASE_URL is not set on the server.", 503);
  }
  return `${base}/backup/${code}`;
}

function emailFor({ tenant, run, link, logoUrl }) {
  const name = tenant.name ?? tenant.code ?? "your shop";
  const counts = run.rowCounts ?? {};
  const date = displayDate(run.businessDate);
  const kind = run.trigger === DataBackupTrigger.MANUAL ? "" : `${String(run.frequency ?? "DAILY").toLowerCase()} `;
  const keptUntil = run.deleteAfter
    ? new Date(run.deleteAfter).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" })
    : "further notice";
  const text = [
    "Hello,",
    "",
    `Your ${kind}data backup for ${name} is ready (${date}, ${sizeLabel(run.sizeBytes)}).`,
    "",
    `Customers: ${counts.customers ?? 0}`,
    `Schemes: ${counts.schemes ?? 0}`,
    `Payments: ${counts.payments ?? 0}`,
    `Store orders: ${counts.store_orders ?? 0}`,
    "",
    "Download it here:",
    link,
    `The backup is kept until ${keptUntil}.`,
    "",
    "The file has an Excel workbook and the same data as JSON. It contains your customers' personal and payment details: keep it safe and don't forward this email.",
    "",
    "— Swarna Grow",
    "",
    "You get this email because backups are switched on in Settings → Data backup.",
  ].join("\n");
  const html = `<!doctype html><html><body style="margin:0;background:#f7f1ea;font-family:Arial,Helvetica,sans-serif;color:#2b1a12">
<div style="max-width:560px;margin:0 auto;padding:28px 18px">
  <div style="font-weight:700;font-size:18px;color:#5e1622;letter-spacing:.5px">${logoUrl ? `<img src="${escapeHtml(logoUrl)}" alt="Swarna Grow" width="60" height="35" style="display:block;border:0;height:35px;width:auto">` : "SWARNA GROW"}</div>
  <div style="background:#fff;border-radius:14px;padding:24px;margin-top:14px;border:1px solid #ecdccb">
    <p style="margin:0 0 6px;font-size:13px;color:#8a6d5a">${escapeHtml(name)}</p>
    <h1 style="margin:0 0 12px;font-size:20px">Your ${escapeHtml(kind)}data backup is ready</h1>
    <p style="margin:0 0 16px;font-size:14px;color:#5c4637">${escapeHtml(date)} · ${escapeHtml(sizeLabel(run.sizeBytes))} · ${counts.customers ?? 0} customers · ${counts.payments ?? 0} payments</p>
    <a href="${escapeHtml(link)}" style="display:inline-block;background:#5e1622;color:#fff;text-decoration:none;padding:13px 24px;border-radius:12px;font-weight:700">Open download page</a>
    <p style="margin:14px 0 0;font-size:13px;color:#5c4637">Kept until ${escapeHtml(keptUntil)}.</p>
    <p style="margin:18px 0 0;font-size:12px;color:#8a6d5a">This backup contains your customers' personal and payment details. Keep it safe and don't forward this email.</p>
  </div>
  <p style="font-size:11px;color:#a08877;margin-top:14px">You get this email because backups are switched on in Settings → Data backup.</p>
</div></body></html>`;
  return { subject: `Swarna Grow data backup – ${name} – ${date}`, text, html };
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
}

async function markFailure(runId, error, attempts) {
  const final = attempts >= DATA_BACKUP_MAX_ATTEMPTS;
  // Waiting for a retry: READY only if the file is already stored (just the email failed),
  // otherwise back to QUEUED so Settings doesn't show a backup as ready when none was built.
  const stored = final ? null : await DataBackupRun.exists({ _id: runId, objectKey: { $type: "string" } });
  await DataBackupRun.updateOne(
    { _id: runId },
    {
      $set: {
        status: final ? DataBackupRunStatus.FAILED : stored ? DataBackupRunStatus.READY : DataBackupRunStatus.QUEUED,
        errorCode: error?.code ? String(error.code) : "BACKUP_FAILED",
        errorMessage: String(error?.message ?? error).slice(0, 500),
        ...(final ? { finishedAt: new Date() } : {}),
      },
    },
  );
  return final;
}

/**
 * Builds (if not built yet), stores and emails one backup. Throws on a retryable failure so the
 * queue retries; after the last attempt the run is FAILED and the error shows in Settings.
 */
export async function processDataBackupRun(runId, { now = new Date(), send = sendMail, pageBaseUrl } = {}) {
  const run = await DataBackupRun.findById(runId).lean();
  if (!run) return { outcome: "NOT_FOUND" };
  if (run.status === DataBackupRunStatus.SENT) return { outcome: run.status };
  if (run.status === DataBackupRunStatus.FAILED && Number(run.attempts ?? 0) >= DATA_BACKUP_MAX_ATTEMPTS) {
    return { outcome: run.status };
  }
  const attempts = Number(run.attempts ?? 0) + 1;
  const claimed = await DataBackupRun.findOneAndUpdate(
    {
      _id: run._id,
      status: { $ne: DataBackupRunStatus.SENT },
      $or: [{ processingUntil: null }, { processingUntil: { $lt: new Date() } }],
    },
    {
      $set: {
        attempts,
        processingUntil: new Date(Date.now() + 30 * 60_000),
        startedAt: run.startedAt ?? now,
        ...(run.objectKey ? {} : { status: DataBackupRunStatus.BUILDING }),
      },
    },
  );
  if (!claimed) return { outcome: "BUSY" };
  const tenant = await Tenant.findById(run.tenantId).select("_id name code settings").lean();
  let workDir = null;
  try {
    if (!tenant) throw new AppError("TENANT_NOT_FOUND", "Jeweller not found.", 404);
    let current = { ...run, attempts };
    if (!run.objectKey) {
      const built = await buildTenantBackup({ tenant, now });
      workDir = built.workDir;
      const objectKey = prefixStorageObjectKey(`${tenant._id}/data_backup/${run._id}/${built.fileName}`);
      const tier = run.retentionTier ?? retentionTierFor({ trigger: run.trigger, now });
      await storageProvider.uploadFileFromPath({
        objectKey,
        filePath: built.zipPath,
        contentType: "application/zip",
        // Backstop for the nightly cleanup: S3 lifecycle rules expire files by this tag.
        tags: { "swarna-retention": tier.toLowerCase() },
      });
      const patch = {
        status: DataBackupRunStatus.READY,
        fileName: built.fileName,
        objectKey,
        sizeBytes: built.sizeBytes,
        rowCounts: built.rowCounts,
        retentionTier: tier,
        deleteAfter: deleteAfterFor(tier, now),
      };
      await DataBackupRun.updateOne({ _id: run._id }, { $set: patch });
      current = { ...current, ...patch };
      await removeWorkDir(workDir);
      workDir = null;
    }
    // Send to the addresses in Settings now (they may have changed since the run was queued).
    const configured = backupSettingsOf(tenant).recipients;
    const recipients = configured.length ? configured : current.recipients;
    if (!recipients.length) throw new AppError("DATA_BACKUP_NO_RECIPIENTS", "No email address is set for backups.", 422);
    // A fresh code per attempt: a code whose email never went out is simply replaced.
    const code = crypto.randomBytes(32).toString("base64url");
    const link = backupPageUrl(code, pageBaseUrl);
    await DataBackupRun.updateOne({ _id: run._id }, { $set: { linkTokenHash: hashBackupLinkCode(code) } });
    // The admin app serves the logo, so emails show the real mark next to the link.
    const logoUrl = `${link.slice(0, link.indexOf("/backup/"))}/brand/swarna-grow-logo.png`;
    const sent = await send({ to: recipients, ...emailFor({ tenant, run: current, link, logoUrl }) });
    await DataBackupRun.updateOne(
      { _id: run._id },
      {
        $set: {
          status: DataBackupRunStatus.SENT,
          recipients,
          emailMessageId: sent.messageId,
          sentAt: new Date(),
          finishedAt: new Date(),
        },
        $unset: { errorCode: "", errorMessage: "" },
      },
    );
    return { outcome: DataBackupRunStatus.SENT, link };
  } catch (error) {
    const final = await markFailure(run._id, error, attempts);
    logger.warn({ runId: run._id, tenantId: run.tenantId, attempts, final, err: error?.message }, "Data backup attempt failed");
    if (final) return { outcome: DataBackupRunStatus.FAILED, error: error?.message };
    throw error;
  } finally {
    await DataBackupRun.updateOne({ _id: run._id }, { $unset: { processingUntil: "" } });
    await removeWorkDir(workDir);
  }
}

/* ----------------------------- retention cleanup ----------------------------- */

function missingObject(error) {
  const status = error?.$metadata?.httpStatusCode;
  return status === 404 || error?.name === "NoSuchKey" || error?.Code === "NoSuchKey";
}

/**
 * Nightly: deletes backup files past `deleteAfter` and marks them removed (the row stays for history).
 * A file already gone (for example removed by the S3 lifecycle backstop) counts as deleted. Any other
 * storage error leaves the row for the next night.
 */
export async function purgeExpiredDataBackups(now = new Date(), { batchSize = 200, maxBatches = 10 } = {}) {
  let removed = 0;
  let failed = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const due = await DataBackupRun.find({
      deleteAfter: { $lte: now },
      objectKey: { $type: "string" },
      fileDeletedAt: null,
      processingUntil: null,
    })
      .select("_id objectKey")
      .limit(batchSize)
      .lean();
    for (const row of due) {
      try {
        await storageProvider.deleteObject(row.objectKey);
      } catch (error) {
        if (!missingObject(error)) {
          failed += 1;
          logger.warn({ runId: row._id, err: error?.message }, "Backup file delete failed; will retry next night");
          continue;
        }
      }
      await DataBackupRun.updateOne({ _id: row._id }, { $set: { fileDeletedAt: now }, $unset: { objectKey: "" } });
      removed += 1;
    }
    if (due.length < batchSize) break;
  }
  return { removed, failed };
}

/* ----------------------------- public download page ----------------------------- */

async function runForCode(code) {
  const text = String(code ?? "");
  if (text.length < 20 || text.length > 100) return null;
  return DataBackupRun.findOne({ linkTokenHash: hashBackupLinkCode(text) }).lean();
}

function linkUnavailable() {
  return new AppError("BACKUP_LINK_UNAVAILABLE", "This backup link is not valid or has been turned off.", 404);
}

function backupRemoved(run) {
  return new AppError("BACKUP_REMOVED", "This backup was removed after its keep period.", 410, {
    removedAt: run.fileDeletedAt ?? run.deleteAfter ?? null,
    businessDate: run.businessDate ?? null,
  });
}

/** Link checks shared by the page and the Download button. */
async function usableRunForCode(code) {
  const run = await runForCode(code);
  if (!run || run.linkRevokedAt) throw linkUnavailable();
  if (run.fileDeletedAt || !run.objectKey) {
    if (run.fileDeletedAt) throw backupRemoved(run);
    throw linkUnavailable();
  }
  return run;
}

/** What the public page shows. No ids, keys or email addresses. */
export async function publicBackupDetails(code) {
  const run = await usableRunForCode(code);
  const tenant = await Tenant.findById(run.tenantId).select("name code").lean();
  return {
    shopName: tenant?.name ?? null,
    kind: run.trigger === DataBackupTrigger.MANUAL ? "ON_DEMAND" : run.frequency ?? "DAILY",
    businessDate: run.businessDate,
    dataAsOf: run.startedAt ?? run.createdAt,
    fileName: run.fileName,
    sizeBytes: run.sizeBytes ?? 0,
    rowCounts: run.rowCounts ?? {},
    keptUntil: run.deleteAfter ?? null,
  };
}

/** Download button: a fresh 15-minute signed URL, logged on the run. */
export async function publicBackupDownload(code, { ip, userAgent } = {}) {
  const run = await usableRunForCode(code);
  const url = await storageProvider.presignDownload(run.objectKey, { fileName: run.fileName });
  const at = new Date();
  await DataBackupRun.updateOne(
    { _id: run._id },
    {
      $inc: { downloadCount: 1 },
      $set: { lastDownloadedAt: at },
      $push: {
        downloads: {
          $each: [{ at, ip: String(ip ?? "").slice(0, 64), userAgent: String(userAgent ?? "").slice(0, 200) }],
          $slice: -50,
        },
      },
    },
  );
  return { url, fileName: run.fileName };
}

/* ----------------------------- admin (Settings) ----------------------------- */

export async function listDataBackupRuns(tenantId, limit = 10) {
  const rows = await DataBackupRun.find({ tenantId }).sort({ createdAt: -1 }).limit(limit).lean();
  return rows.map((row) => ({
    id: row._id,
    trigger: row.trigger,
    frequency: row.frequency,
    businessDate: row.businessDate,
    status: row.status,
    recipients: row.recipients ?? [],
    fileName: row.fileName ?? null,
    sizeBytes: row.sizeBytes ?? 0,
    rowCounts: row.rowCounts ?? null,
    downloadable: Boolean(row.objectKey) && !row.fileDeletedAt,
    retentionTier: row.retentionTier ?? null,
    keptUntil: row.deleteAfter ?? null,
    removedAt: row.fileDeletedAt ?? null,
    linkActive: Boolean(row.linkTokenHash) && !row.linkRevokedAt && !row.fileDeletedAt,
    linkRevokedAt: row.linkRevokedAt ?? null,
    downloadCount: row.downloadCount ?? 0,
    lastDownloadedAt: row.lastDownloadedAt ?? null,
    recentDownloads: (row.downloads ?? []).slice(-5).reverse(),
    createdAt: row.createdAt,
    sentAt: row.sentAt ?? null,
    errorMessage: [DataBackupRunStatus.FAILED, DataBackupRunStatus.READY, DataBackupRunStatus.QUEUED].includes(row.status) ? row.errorMessage ?? null : null,
  }));
}

export async function adminBackupDownloadUrl(tenantId, runId) {
  const row = await DataBackupRun.findOne({ _id: runId, tenantId }).lean();
  if (row?.fileDeletedAt) throw backupRemoved(row);
  if (!row?.objectKey) throw new AppError("DATA_BACKUP_NOT_AVAILABLE", "This backup file is not available.", 404);
  return { url: await storageProvider.presignDownload(row.objectKey, { fileName: row.fileName }), fileName: row.fileName };
}

export async function revokeBackupLink(tenantId, runId, revokedBy) {
  const row = await DataBackupRun.findOne({ _id: runId, tenantId }).lean();
  if (!row) throw new AppError("DATA_BACKUP_NOT_FOUND", "Backup not found.", 404);
  if (!row.linkRevokedAt) {
    await DataBackupRun.updateOne({ _id: runId, tenantId }, { $set: { linkRevokedAt: new Date(), linkRevokedBy: revokedBy } });
  }
  return (await listDataBackupRuns(tenantId, 50)).find((item) => item.id === runId);
}
