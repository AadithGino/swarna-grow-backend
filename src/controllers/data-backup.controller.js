import { env } from "../config/env.js";
import { AuditEntityType } from "../constants/enums.js";
import { sendSuccess } from "../lib/response.js";
import { mailerConfigured } from "../integrations/mailer.js";
import { Tenant } from "../models/index.js";
import { writeAudit } from "../services/audit.service.js";
import {
  adminBackupDownloadUrl,
  backupSettingsOf,
  listDataBackupRuns,
  publicBackupDetails,
  publicBackupDownload,
  requestManualDataBackup,
  revokeBackupLink,
} from "../services/data-backup/data-backup.service.js";

async function settingsResponse(tenantId) {
  const tenant = await Tenant.findById(tenantId).select("settings").lean();
  return {
    settings: backupSettingsOf(tenant),
    // False until the server has SMTP and the download page address; the tab explains it.
    emailReady: mailerConfigured() && Boolean(String(env.BACKUP_PAGE_BASE_URL ?? "").trim()),
    schedule: "Daily at 5:00 AM IST. Weekly backups go out on Mondays and monthly backups on the 1st.",
    runs: await listDataBackupRuns(tenantId),
  };
}

export const getSettings = async (req, res) => sendSuccess(res, await settingsResponse(req.auth.tenantId));

export const putSettings = async (req, res) => {
  const tenantId = req.auth.tenantId;
  const before = backupSettingsOf(await Tenant.findById(tenantId).select("settings").lean());
  const next = { ...req.body, updatedAt: new Date(), updatedBy: req.auth.id };
  await Tenant.updateOne({ _id: tenantId }, { $set: { "settings.dataBackup": next } });
  await writeAudit({
    req,
    action: "DATA_BACKUP_SETTINGS_UPDATED",
    entityType: AuditEntityType.TENANT,
    entityId: tenantId,
    before: { enabled: before.enabled, recipients: before.recipients, frequency: before.frequency },
    after: { enabled: next.enabled, recipients: next.recipients, frequency: next.frequency },
  });
  return sendSuccess(res, await settingsResponse(tenantId));
};

export const runNow = async (req, res) => {
  const run = await requestManualDataBackup({ tenantId: req.auth.tenantId, requestedBy: req.auth.id });
  await writeAudit({ req, action: "DATA_BACKUP_REQUESTED", entityType: AuditEntityType.TENANT, entityId: req.auth.tenantId, after: { runId: run._id } });
  return sendSuccess(res, { runId: run._id, status: run.status }, {}, 202);
};

export const listRuns = async (req, res) => sendSuccess(res, await listDataBackupRuns(req.auth.tenantId, 20));

export const download = async (req, res) => {
  const result = await adminBackupDownloadUrl(req.auth.tenantId, req.params.runId);
  await writeAudit({ req, action: "DATA_BACKUP_DOWNLOADED", entityType: AuditEntityType.TENANT, entityId: req.auth.tenantId, after: { runId: req.params.runId } });
  return sendSuccess(res, result);
};

export const revokeLink = async (req, res) => {
  const result = await revokeBackupLink(req.auth.tenantId, req.params.runId, req.auth.id);
  await writeAudit({ req, action: "DATA_BACKUP_LINK_TURNED_OFF", entityType: AuditEntityType.TENANT, entityId: req.auth.tenantId, after: { runId: req.params.runId } });
  return sendSuccess(res, result);
};

/* Public download page (no sign-in): the link code is the only key. */
export const publicDetails = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  return sendSuccess(res, await publicBackupDetails(req.params.code));
};

export const publicDownload = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  return sendSuccess(res, await publicBackupDownload(req.params.code, { ip: req.ip, userAgent: req.get("user-agent") }));
};
