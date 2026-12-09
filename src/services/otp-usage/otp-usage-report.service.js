/**
 * OTP usage reports for the admin panel (one jeweller) and the platform panel (everyone).
 * Counts come from OtpDailyUsage; the recent list from OtpEvent (kept 90 days).
 */
import { env } from "../../config/env.js";
import { AppError } from "../../lib/app-error.js";
import { loadTenantMessageCentralCredentials, messageCentralConfiguredForOtp } from "../../lib/message-central-credentials.js";
import { OtpDailyUsage, OtpEvent, Tenant } from "../../models/index.js";
import { reportRange } from "../online-payments-report.service.js";
import { istDay, otpMobileHash } from "./otp-usage-recorder.js";

const DAY_MS = 86_400_000;
const COUNTERS = ["requested", "sent", "reused", "failed", "blocked", "verified", "wrongAttempts"];
export const PURPOSE_LABEL = {
  LOGIN: "Customer login",
  SIGNUP: "Customer sign-up",
  PASSWORD_RESET: "Password reset",
  MERCHANT_SIGNUP: "Jeweller sign-up",
};

const empty = () => Object.fromEntries(COUNTERS.map((key) => [key, 0]));
function add(target, row) {
  for (const key of COUNTERS) target[key] += row[key] ?? 0;
  return target;
}
/** Share of codes delivered (new or reused) that were entered correctly. */
export function withVerifyRate(row) {
  const delivered = row.sent + row.reused;
  return { ...row, verifiedRate: delivered ? Math.round((row.verified / delivered) * 1000) / 10 : null };
}

function purposeKey(row) {
  // Merchant sign-up has no jeweller; its rows use tenantKey "platform" and purpose SIGNUP.
  return row.tenantKey === "platform" && row.purpose === "SIGNUP" ? "MERCHANT_SIGNUP" : row.purpose;
}

function daysBetween(from, to) {
  const out = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += DAY_MS) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

function summarise(rows, range) {
  const totals = empty();
  const purposes = new Map();
  const payers = new Map();
  const daily = new Map();
  for (const row of rows) {
    add(totals, row);
    const purpose = purposeKey(row);
    add(purposes.get(purpose) ?? purposes.set(purpose, empty()).get(purpose), row);
    add(payers.get(row.payer) ?? payers.set(row.payer, empty()).get(row.payer), row);
    add(daily.get(row.day) ?? daily.set(row.day, empty()).get(row.day), row);
  }
  return {
    range: { from: range.from, to: range.to },
    totals: withVerifyRate(totals),
    byPurpose: [...purposes.entries()]
      .map(([purpose, row]) => ({ purpose, label: PURPOSE_LABEL[purpose] ?? purpose, ...withVerifyRate(row) }))
      .sort((a, b) => b.requested - a.requested),
    byPayer: [...payers.entries()].map(([payer, row]) => ({ payer, ...withVerifyRate(row) })),
    daily: daysBetween(range.from, range.to).map((day) => ({ day, ...withVerifyRate(daily.get(day) ?? empty()) })),
  };
}

/**
 * Abuse signals from the last 15 days of one jeweller's daily rows:
 * a spike (today ≥ 50 requests and ≥ 3× the average of the 14 days before) or a low verified
 * rate over the last 7 days (≥ 30 delivered, under 40% entered) — bots requesting codes look like this.
 */
export function otpAlerts(rows, now = new Date()) {
  const today = istDay(now);
  const byDay = new Map();
  for (const row of rows) add(byDay.get(row.day) ?? byDay.set(row.day, empty()).get(row.day), row);
  const alerts = [];
  const todayRow = byDay.get(today) ?? empty();
  const previous = [];
  for (let i = 1; i <= 14; i += 1) previous.push(byDay.get(istDay(new Date(now - i * DAY_MS)))?.requested ?? 0);
  const average = previous.reduce((a, b) => a + b, 0) / 14;
  if (todayRow.requested >= 50 && todayRow.requested >= 3 * Math.max(average, 1)) {
    alerts.push({
      code: "OTP_SPIKE",
      message: `${todayRow.requested} OTP requests today, against about ${Math.round(average)} a day normally.`,
    });
  }
  const week = empty();
  for (let i = 0; i < 7; i += 1) add(week, byDay.get(istDay(new Date(now - i * DAY_MS))) ?? empty());
  const weekRate = withVerifyRate(week);
  if (week.sent + week.reused >= 30 && weekRate.verifiedRate < 40) {
    alerts.push({
      code: "OTP_LOW_VERIFY",
      message: `Only ${weekRate.verifiedRate}% of OTPs sent in the last 7 days were entered. This can mean bots are requesting codes.`,
    });
  }
  return alerts;
}

async function smsAccountFor(tenantId) {
  try {
    const credentials = await loadTenantMessageCentralCredentials(tenantId);
    if (messageCentralConfiguredForOtp(credentials)) return "OWN";
  } catch {
    /* fall through */
  }
  return env.OTP_PROVIDER === "mock" || env.PROVIDER_MODE === "mock" ? "NONE" : "PLATFORM";
}

/** Admin panel: one jeweller's OTP usage. */
export async function tenantOtpUsage({ tenantId, from, to, now = new Date() }) {
  const range = reportRange({ from, to }, now);
  const alertFrom = istDay(new Date(now - 15 * DAY_MS));
  const [rows, recent, smsAccount] = await Promise.all([
    OtpDailyUsage.find({ tenantKey: String(tenantId), day: { $gte: range.from, $lte: range.to } }).lean(),
    OtpDailyUsage.find({ tenantKey: String(tenantId), day: { $gte: alertFrom } }).lean(),
    smsAccountFor(tenantId),
  ]);
  return { ...summarise(rows, range), smsAccount, alerts: otpAlerts(recent, now) };
}

function eventStatus(event, now) {
  if (event.outcome !== "SENT" && event.outcome !== "REUSED") return event.outcome;
  if (event.verifiedAt) return "VERIFIED";
  if (event.failedAttempts >= Number(env.OTP_MAX_ATTEMPTS ?? 5)) return "TOO_MANY_WRONG";
  const ttlMs = Number(env.OTP_TTL_SECONDS ?? 300) * 1000;
  return now - new Date(event.createdAt).getTime() > ttlMs ? "NOT_USED" : "WAITING";
}

/** Recent OTPs for one jeweller, newest first; `mobile` searches by number (hashed, never stored). */
export async function listOtpEvents({ tenantId, mobile, cursor, limit = 25, now = new Date() }) {
  const size = Math.min(100, Math.max(1, Number(limit) || 25));
  const filter = { tenantId: String(tenantId) };
  if (mobile) {
    const digits = String(mobile).replace(/\D/g, "");
    if (digits.length < 10) throw new AppError("VALIDATION_FAILED", "Enter the full 10-digit mobile number to search.", 400);
    filter.mobileHash = otpMobileHash(digits);
  }
  if (cursor) {
    const at = new Date(String(cursor));
    if (!Number.isNaN(at.getTime())) filter.createdAt = { $lt: at };
  }
  const rows = await OtpEvent.find(filter).sort({ createdAt: -1 }).limit(size + 1)
    .select("purpose channel payer outcome mobileMasked verifiedAt failedAttempts createdAt errorCode").lean();
  const page = rows.slice(0, size);
  return {
    data: page.map((row) => ({
      id: row._id,
      at: row.createdAt,
      mobile: row.mobileMasked,
      purpose: row.purpose,
      purposeLabel: PURPOSE_LABEL[row.purpose] ?? row.purpose,
      payer: row.payer,
      outcome: row.outcome,
      status: eventStatus(row, now),
      wrongAttempts: row.failedAttempts ?? 0,
      verifiedAt: row.verifiedAt ?? null,
    })),
    nextCursor: rows.length > size ? page[page.length - 1].createdAt.toISOString() : null,
  };
}

/** Platform panel: everyone's OTP usage, per jeweller, with alerts and an optional cost estimate. */
export async function platformOtpUsage({ from, to, now = new Date() }) {
  const range = reportRange({ from, to }, now);
  const alertFrom = istDay(new Date(now - 15 * DAY_MS));
  const [rows, recent] = await Promise.all([
    OtpDailyUsage.find({ day: { $gte: range.from, $lte: range.to } }).lean(),
    OtpDailyUsage.find({ day: { $gte: alertFrom } }).lean(),
  ]);
  const summary = summarise(rows, range);
  const perTenant = new Map();
  for (const row of rows) {
    const entry = perTenant.get(row.tenantKey) ?? perTenant.set(row.tenantKey, { totals: empty(), platformSent: 0, ownSent: 0 }).get(row.tenantKey);
    add(entry.totals, row);
    if (row.payer === "PLATFORM") entry.platformSent += row.sent;
    if (row.payer === "TENANT") entry.ownSent += row.sent;
  }
  const recentByTenant = new Map();
  for (const row of recent) (recentByTenant.get(row.tenantKey) ?? recentByTenant.set(row.tenantKey, []).get(row.tenantKey)).push(row);
  for (const key of recentByTenant.keys()) {
    if (!perTenant.has(key)) perTenant.set(key, { totals: empty(), platformSent: 0, ownSent: 0 });
  }
  const ids = [...perTenant.keys()].filter((key) => key !== "platform");
  const tenants = await Tenant.find({ _id: { $in: ids } }).select("_id name code").lean();
  const info = new Map(tenants.map((t) => [t._id, t]));
  const costPerSms = Number(env.OTP_SMS_COST_PAISE ?? 0);
  const tenantRows = [...perTenant.entries()].map(([key, entry]) => ({
    tenantId: key === "platform" ? null : key,
    name: key === "platform" ? "Jeweller sign-up (no shop yet)" : info.get(key)?.name ?? key,
    tenantCode: key === "platform" ? null : info.get(key)?.code ?? null,
    ...withVerifyRate(entry.totals),
    sentOnPlatformAccount: entry.platformSent,
    sentOnOwnAccount: entry.ownSent,
    alerts: otpAlerts(recentByTenant.get(key) ?? [], now),
  })).sort((a, b) => b.requested - a.requested);
  const platformSent = tenantRows.reduce((sum, row) => sum + row.sentOnPlatformAccount, 0);
  return {
    ...summary,
    estimatedPlatformCostPaise: costPerSms > 0 ? platformSent * costPerSms : null,
    costPerSmsPaise: costPerSms > 0 ? costPerSms : null,
    tenants: tenantRows,
    alerts: tenantRows.flatMap((row) => row.alerts.map((alert) => ({ ...alert, tenantId: row.tenantId, name: row.name }))),
  };
}
