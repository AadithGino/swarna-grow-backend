import mongoose from "mongoose";
import { baseOptions, enumField, integerField, stringId } from "./schema-helpers.js";

/** Result of an OTP send request. Only SENT means an SMS went out (and was paid for). */
export const OtpSendOutcome = Object.freeze({
  SENT: "SENT",
  /** The provider already had a live code for this number; no new SMS. */
  REUSED: "REUSED",
  /** The SMS provider refused or errored. */
  FAILED: "FAILED",
  /** Stopped by the per-number / per-IP / per-jeweller budgets. */
  RATE_LIMITED: "RATE_LIMITED",
  /** Asked again before the resend wait was over. */
  COOLDOWN: "COOLDOWN",
  NOT_CONFIGURED: "NOT_CONFIGURED",
  ERROR: "ERROR",
});

/** Whose SMS account sent it: the jeweller's own Message Central account, or the platform's. */
export const OtpPayer = Object.freeze({ TENANT: "TENANT", PLATFORM: "PLATFORM", NONE: "NONE" });

export const OTP_EVENT_RETENTION_DAYS = 90;

/**
 * One OTP send request (customer login/signup/password reset, merchant signup). Never stores the
 * code or the full number: `mobileMasked` for display, `mobileHash` (salted SHA-256) for search and
 * repeat counts. Rows expire after 90 days; `OtpDailyUsage` keeps the counts long term.
 */
const otpEventSchema = new mongoose.Schema({
  _id: stringId("otpe"),
  /** Null for merchant signup (no jeweller yet). */
  tenantId: { type: String, default: null },
  tenantCode: { type: String, default: null },
  purpose: { type: String, required: true, maxlength: 40 },
  channel: { type: String, default: null, maxlength: 40 },
  payer: enumField(OtpPayer, { default: OtpPayer.NONE }),
  outcome: enumField(OtpSendOutcome, { required: true }),
  /** Links the send to its verification (the otpId returned to the app). */
  otpId: { type: String, default: null },
  mobileMasked: { type: String, default: null },
  mobileHash: { type: String, default: null },
  countryCode: { type: String, default: null },
  ipHash: { type: String, default: null },
  verifiedAt: { type: Date, default: null },
  failedAttempts: integerField({ min: 0 }),
  errorCode: { type: String, default: null, maxlength: 60 },
  expiresAt: { type: Date, required: true },
}, baseOptions);

otpEventSchema.index({ tenantId: 1, createdAt: -1 });
otpEventSchema.index({ tenantId: 1, mobileHash: 1, createdAt: -1 });
otpEventSchema.index({ otpId: 1 }, { partialFilterExpression: { otpId: { $type: "string" } } });
otpEventSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/**
 * Per jeweller, per IST day, per purpose/channel/payer: counters bumped with $inc on every send and
 * verification. Dashboards read these; they are kept long term. `tenantKey` is the tenantId or
 * "platform" for merchant signup, so the unique key never contains null.
 */
const otpDailyUsageSchema = new mongoose.Schema({
  _id: stringId("otpd"),
  tenantKey: { type: String, required: true },
  tenantId: { type: String, default: null },
  day: { type: String, required: true },
  purpose: { type: String, required: true },
  channel: { type: String, required: true },
  payer: enumField(OtpPayer, { required: true }),
  requested: integerField({ min: 0 }),
  sent: integerField({ min: 0 }),
  reused: integerField({ min: 0 }),
  failed: integerField({ min: 0 }),
  blocked: integerField({ min: 0 }),
  verified: integerField({ min: 0 }),
  wrongAttempts: integerField({ min: 0 }),
}, baseOptions);

otpDailyUsageSchema.index({ tenantKey: 1, day: 1, purpose: 1, channel: 1, payer: 1 }, { unique: true });
otpDailyUsageSchema.index({ day: 1 });

export const OtpEvent = mongoose.model("OtpEvent", otpEventSchema);
export const OtpDailyUsage = mongoose.model("OtpDailyUsage", otpDailyUsageSchema);
