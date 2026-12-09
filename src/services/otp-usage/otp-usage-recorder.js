/**
 * Records OTP usage: one OtpEvent per send request plus daily counters. Called from otp.provider.
 * Writes run in the background and never throw into the OTP flow: a tracking failure must not
 * block a customer's login. Tests can await `flushOtpUsage()`.
 */
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { hmacSha256 } from "../../lib/crypto.js";
import { canonicalMobile, maskMobile } from "../../lib/mobile.js";
import { OTP_EVENT_RETENTION_DAYS, OtpDailyUsage, OtpEvent, OtpPayer, OtpSendOutcome } from "../../models/index.js";
import { databaseReady } from "../../config/database.js";

const pending = new Set();
/** otpId → the write creating its OtpEvent, so a quick verification never runs before it. */
const creating = new Map();

function track(promise) {
  const p = promise
    .catch((err) => logger.warn({ err: err?.message }, "OTP usage tracking write failed"))
    .finally(() => pending.delete(p));
  pending.add(p);
}

/** Waits for background tracking writes (tests, graceful shutdown). */
export async function flushOtpUsage() {
  while (pending.size) await Promise.allSettled([...pending]);
}

export function istDay(date = new Date()) {
  return new Date(date.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);
}

/** Salted hash of the canonical number: lets staff search by number without storing it. */
export function otpMobileHash(mobile) {
  const digits = String(canonicalMobile(String(mobile ?? ""))).replace(/\D/g, "");
  if (!digits) return null;
  return hmacSha256(`${env.INTEGRATION_ENCRYPTION_KEY}:otp-mobile`, digits.slice(-10));
}

function ipHash(request) {
  const raw = request?.ip ?? request?.socket?.remoteAddress;
  return raw ? hmacSha256(`${env.INTEGRATION_ENCRYPTION_KEY}:otp-ip`, String(raw)).slice(0, 24) : null;
}

export function payerForPlan(plan) {
  if (!plan || plan.channel === "mock") return OtpPayer.NONE;
  if (plan.channel === "message_central" && plan.tenantId) return OtpPayer.TENANT;
  return OtpPayer.PLATFORM;
}

export function outcomeForError(error) {
  switch (error?.code) {
    case "OTP_RATE_LIMITED": return OtpSendOutcome.RATE_LIMITED;
    case "OTP_RESEND_COOLDOWN": return OtpSendOutcome.COOLDOWN;
    case "OTP_DELIVERY_FAILED": return OtpSendOutcome.FAILED;
    case "OTP_NOT_CONFIGURED": return OtpSendOutcome.NOT_CONFIGURED;
    default: return OtpSendOutcome.ERROR;
  }
}

const COUNTER_FOR_OUTCOME = {
  SENT: "sent",
  REUSED: "reused",
  FAILED: "failed",
  RATE_LIMITED: "blocked",
  COOLDOWN: "blocked",
  NOT_CONFIGURED: "failed",
  ERROR: "failed",
};

function bumpDaily({ tenantId, purpose, channel, payer, at = new Date() }, inc) {
  const tenantKey = tenantId ? String(tenantId) : "platform";
  return OtpDailyUsage.updateOne(
    { tenantKey, day: istDay(at), purpose: String(purpose), channel: channel ?? "unknown", payer },
    { $inc: inc, $setOnInsert: { tenantId: tenantId ? String(tenantId) : null } },
    { upsert: true },
  );
}

/**
 * @param {{ params: object, trace: { channel?: string, payer?: string }, outcome: string, otpId?: string,
 *   error?: Error, request?: object }} input
 */
export function recordOtpSend({ params, trace = {}, outcome, otpId = null, error = null, request = null }) {
  if (!databaseReady()) return;
  const now = new Date();
  const payer = trace.payer ?? OtpPayer.NONE;
  const channel = trace.channel ?? null;
  const tenantId = params?.tenantId ? String(params.tenantId) : null;
  const created = (async () => {
    await OtpEvent.create({
      tenantId,
      tenantCode: params?.tenantCode ? String(params.tenantCode).toUpperCase() : null,
      purpose: String(params?.purpose ?? "UNKNOWN"),
      channel,
      payer,
      outcome,
      otpId: otpId ?? null,
      mobileMasked: params?.mobile ? maskMobile(params.mobile) : null,
      mobileHash: otpMobileHash(params?.mobile),
      countryCode: trace.countryCode ?? null,
      ipHash: ipHash(request),
      errorCode: error?.code ?? (error ? "ERROR" : null),
      expiresAt: new Date(now.getTime() + OTP_EVENT_RETENTION_DAYS * 86_400_000),
    });
    await bumpDaily(
      { tenantId, purpose: params?.purpose ?? "UNKNOWN", channel, payer, at: now },
      { requested: 1, [COUNTER_FOR_OUTCOME[outcome] ?? "failed"]: 1 },
    );
  })();
  if (otpId) {
    const settled = created.catch(() => {});
    creating.set(otpId, settled);
    settled.finally(() => { if (creating.get(otpId) === settled) creating.delete(otpId); });
  }
  track(created);
}

/** A correct code marks the send verified (once); a wrong one counts an attempt. */
export function recordOtpVerify({ otpId, ok }) {
  if (!otpId || !databaseReady()) return;
  track((async () => {
    await creating.get(otpId);
    const event = ok
      ? await OtpEvent.findOneAndUpdate({ otpId, verifiedAt: null }, { $set: { verifiedAt: new Date() } }, { new: true, sort: { createdAt: 1 } }).lean()
      : await OtpEvent.findOneAndUpdate({ otpId }, { $inc: { failedAttempts: 1 } }, { new: true, sort: { createdAt: -1 } }).lean();
    if (!event) return;
    await bumpDaily(
      { tenantId: event.tenantId, purpose: event.purpose, channel: event.channel, payer: event.payer },
      ok ? { verified: 1 } : { wrongAttempts: 1 },
    );
  })());
}
