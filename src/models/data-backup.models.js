import mongoose from "mongoose";
import { baseOptions, enumField, integerField, stringId, tenantField } from "./schema-helpers.js";

export const DataBackupFrequency = Object.freeze({ DAILY: "DAILY", WEEKLY: "WEEKLY", MONTHLY: "MONTHLY" });
export const DataBackupRunStatus = Object.freeze({
  QUEUED: "QUEUED",
  BUILDING: "BUILDING",
  /** File built and stored; email not sent yet (or being retried). */
  READY: "READY",
  SENT: "SENT",
  FAILED: "FAILED",
});
export const DataBackupTrigger = Object.freeze({ SCHEDULE: "SCHEDULE", MANUAL: "MANUAL" });
/** How long a backup file is kept: set from the IST date when the backup is created. */
export const DataBackupRetentionTier = Object.freeze({ DAILY: "DAILY", WEEKLY: "WEEKLY", MONTHLY: "MONTHLY", MANUAL: "MANUAL" });

/**
 * One backup of a jeweller's data: built, stored in S3 until `deleteAfter` (by retention tier),
 * and emailed as a link to the public download page. Only a SHA-256 of the link code is stored;
 * the link works until the file is removed or the link is turned off in Settings.
 * `runKey` makes a scheduled backup happen once per jeweller per IST day.
 */
const dataBackupRunSchema = new mongoose.Schema({
  _id: stringId("dbk"),
  tenantId: tenantField,
  runKey: { type: String, required: true },
  trigger: enumField(DataBackupTrigger, { required: true }),
  frequency: enumField(DataBackupFrequency),
  businessDate: { type: String, required: true },
  status: enumField(DataBackupRunStatus, { default: DataBackupRunStatus.QUEUED }),
  requestedBy: String,
  recipients: { type: [String], default: [] },
  fileName: String,
  objectKey: String,
  sizeBytes: integerField(),
  rowCounts: { type: mongoose.Schema.Types.Mixed, default: undefined },
  retentionTier: enumField(DataBackupRetentionTier, { default: DataBackupRetentionTier.DAILY }),
  /** When the nightly cleanup deletes the file (set when the file is stored). */
  deleteAfter: Date,
  /** When the file was deleted from storage; the history row stays. */
  fileDeletedAt: Date,
  attempts: integerField(),
  /** Set while a worker is building or emailing this run; stops two workers doing it at once. */
  processingUntil: Date,
  linkTokenHash: { type: String, default: null },
  linkRevokedAt: Date,
  linkRevokedBy: String,
  downloadCount: integerField(),
  lastDownloadedAt: Date,
  /** Last 50 downloads through the public page. */
  downloads: { type: [{ _id: false, at: Date, ip: String, userAgent: String }], default: [] },
  emailMessageId: String,
  sentAt: Date,
  startedAt: Date,
  finishedAt: Date,
  errorCode: String,
  errorMessage: String,
}, baseOptions);
dataBackupRunSchema.index({ tenantId: 1, runKey: 1 }, { unique: true });
dataBackupRunSchema.index({ tenantId: 1, createdAt: -1 });
dataBackupRunSchema.index({ deleteAfter: 1 }, { partialFilterExpression: { objectKey: { $type: "string" } } });
dataBackupRunSchema.index({ linkTokenHash: 1 }, { unique: true, partialFilterExpression: { linkTokenHash: { $type: "string" } } });

export const DataBackupRun = mongoose.model("DataBackupRun", dataBackupRunSchema);
