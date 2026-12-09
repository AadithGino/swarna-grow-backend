/**
 * Online (PhonePe) payment reporting for the admin panel and the platform panel.
 *
 * Every online checkout leaves a row when it starts: a scheme Payment (mode ONLINE_GATEWAY, starts
 * PENDING) or a store EcommercePaymentAttempt. So "attempts" are those rows created in the range,
 * and their current status says how they ended. Read straight from those collections; no copies.
 */
import { Branch, EcommercePaymentAttempt, Payment, PaymentLink, Tenant, WebhookEvent } from "../models/index.js";
import { PaymentMode } from "../constants/enums.js";
import { gatewayAccountLabel, gatewayFailureReason } from "../lib/payment-gateway-dto.js";
import { gatewayAccountKeyFilter, normalizeGatewayAccountKey } from "../lib/phonepe-gateway-account.js";
import { AppError } from "../lib/app-error.js";

const TZ = "Asia/Kolkata";
const DAY_MS = 86_400_000;
export const STUCK_PENDING_MINUTES = 30;
const MAX_RANGE_DAYS = 400;
const WEBHOOK_PROBLEM_STATUSES = ["SIGNATURE_FAILED", "FAILED", "DEAD_LETTER"];

/** PhonePe webhooks that failed login or processing in the last 24 hours, per jeweller. */
async function webhookProblems(now, tenantId = null) {
  const rows = await WebhookEvent.aggregate([
    {
      $match: {
        status: { $in: WEBHOOK_PROBLEM_STATUSES },
        createdAt: { $gte: new Date(now - DAY_MS) },
        provider: "PHONEPE",
        ...(tenantId ? { tenantId } : {}),
      },
    },
    { $group: { _id: { tenantId: "$tenantId", status: "$status" }, count: { $sum: 1 } } },
  ]);
  const map = new Map();
  for (const row of rows) {
    const entry = map.get(row._id.tenantId) ?? { signatureFailed: 0, failed: 0 };
    if (row._id.status === "SIGNATURE_FAILED") entry.signatureFailed += row.count;
    else entry.failed += row.count;
    map.set(row._id.tenantId, entry);
  }
  return map;
}

function webhookAlert(entry) {
  if (!entry) return null;
  if (entry.signatureFailed >= 3) {
    return { code: "WEBHOOK_LOGIN_FAILING", message: `${entry.signatureFailed} PhonePe webhooks failed login in the last 24 hours. The webhook username or password may be wrong.` };
  }
  if (entry.failed >= 3) {
    return { code: "WEBHOOK_PROCESSING_FAILING", message: `${entry.failed} PhonePe webhooks failed to process in the last 24 hours.` };
  }
  return null;
}

const PAYMENT_SUCCESS = ["SUCCESS", "PARTIALLY_REFUNDED", "REVERSED", "AMOUNT_MISMATCH_PENDING_REVIEW", "UNALLOCATED_PENDING_REVIEW"];
const STORE_SUCCESS = ["SUCCEEDED"];
const STORE_FAILED = ["FAILED", "EXPIRED", "CANCELLED"];
const STORE_PENDING = ["PENDING", "INITIATED"];

const STORE_REASONS = {
  EXPIRED: "Not completed in time (expired)",
  CANCELLED: "Customer cancelled the payment",
};

/** IST day boundaries. `from`/`to` are YYYY-MM-DD (inclusive); default: the last 30 days. */
export function reportRange({ from, to } = {}, now = new Date()) {
  const istToday = new Date(now.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);
  const toDay = /^\d{4}-\d{2}-\d{2}$/.test(String(to ?? "")) ? String(to) : istToday;
  const fromDay = /^\d{4}-\d{2}-\d{2}$/.test(String(from ?? ""))
    ? String(from)
    : new Date(Date.parse(`${toDay}T00:00:00Z`) - 29 * DAY_MS).toISOString().slice(0, 10);
  const start = new Date(`${fromDay}T00:00:00+05:30`);
  const end = new Date(Date.parse(`${toDay}T00:00:00+05:30`) + DAY_MS);
  if (!(end > start)) throw new AppError("VALIDATION_FAILED", "The start date must be on or before the end date.", 400);
  if ((end - start) / DAY_MS > MAX_RANGE_DAYS) throw new AppError("VALIDATION_FAILED", `Pick a range of at most ${MAX_RANGE_DAYS} days.`, 400);
  return { from: fromDay, to: toDay, start, end };
}

const empty = () => ({ attempts: 0, success: 0, failed: 0, pending: 0, collectedPaise: 0 });

function add(target, row) {
  target.attempts += row.attempts ?? 0;
  target.success += row.success ?? 0;
  target.failed += row.failed ?? 0;
  target.pending += row.pending ?? 0;
  target.collectedPaise += row.collectedPaise ?? 0;
  return target;
}

export function withRate(row) {
  const decided = row.success + row.failed;
  return { ...row, successRate: decided ? Math.round((row.success / decided) * 1000) / 10 : null };
}

const countCase = (field, values) => ({ $sum: { $cond: [{ $in: [field, values] }, 1, 0] } });

function paymentGroupStages(match) {
  return [
    { $match: match },
    {
      $group: {
        _id: {
          day: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: TZ } },
          account: { $ifNull: ["$gatewayAccountKey", "MAIN"] },
          tenantId: "$tenantId",
        },
        attempts: { $sum: 1 },
        success: countCase("$status", PAYMENT_SUCCESS),
        failed: countCase("$status", ["FAILED"]),
        pending: countCase("$status", ["PENDING"]),
        collectedPaise: { $sum: { $cond: [{ $in: ["$status", PAYMENT_SUCCESS] }, "$amountPaise", 0] } },
      },
    },
  ];
}

function storeGroupStages(match) {
  return [
    { $match: match },
    {
      $group: {
        _id: {
          day: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: TZ } },
          account: { $ifNull: ["$gatewayAccountKey", "MAIN"] },
          tenantId: "$tenantId",
        },
        attempts: { $sum: 1 },
        success: countCase("$status", STORE_SUCCESS),
        failed: countCase("$status", STORE_FAILED),
        pending: countCase("$status", STORE_PENDING),
        collectedPaise: { $sum: { $cond: [{ $in: ["$status", STORE_SUCCESS] }, "$amountPaise", 0] } },
      },
    },
  ];
}

/** Matches for one jeweller (or all, for the platform), with optional branch and account. */
function matches({ tenantId, branchId, accountKey, start, end }) {
  const base = { createdAt: { $gte: start, $lt: end }, ...(tenantId ? { tenantId } : {}) };
  const payment = { ...base, mode: PaymentMode.ONLINE_GATEWAY };
  const store = { ...base };
  if (branchId) {
    payment.branchId = branchId;
    // Store attempts have no branch of their own: they belong to the branch whose account took them.
    store.gatewayAccountKey = { $regex: `^branch:${String(branchId).replace(/[^\w-]/g, "")}:` };
  }
  if (accountKey) {
    payment.gatewayAccountKey = gatewayAccountKeyFilter(accountKey);
    store.gatewayAccountKey = gatewayAccountKeyFilter(accountKey);
  }
  return { payment, store };
}

async function failureReasons({ paymentMatch, storeMatch, limit = 3000 }) {
  const [payments, attempts] = await Promise.all([
    Payment.find({ ...paymentMatch, status: "FAILED" }).sort({ createdAt: -1 }).limit(limit).select("providerPayload").lean(),
    EcommercePaymentAttempt.find({ ...storeMatch, status: { $in: STORE_FAILED } })
      .sort({ createdAt: -1 }).limit(limit).select("status failureReason providerPayload").lean(),
  ]);
  const counts = new Map();
  const bump = (reason) => {
    const key = reason?.code ?? "UNKNOWN";
    const row = counts.get(key) ?? { code: key, label: reason?.label ?? "No reason recorded", count: 0 };
    row.count += 1;
    counts.set(key, row);
  };
  for (const row of payments) bump(gatewayFailureReason(row.providerPayload));
  for (const row of attempts) {
    const fromPayload = gatewayFailureReason(row.providerPayload);
    if (fromPayload) bump(fromPayload);
    else if (STORE_REASONS[row.status]) bump({ code: row.status, label: STORE_REASONS[row.status] });
    else bump(row.failureReason ? { code: row.failureReason, label: row.failureReason } : null);
  }
  return [...counts.values()].sort((a, b) => b.count - a.count).slice(0, 8);
}

/** Admin panel: one jeweller's online payments for a range. */
export async function onlinePaymentsSummary({ tenantId, branchId = null, accountKey = null, from, to, now = new Date() }) {
  const range = reportRange({ from, to }, now);
  const { payment, store } = matches({ tenantId, branchId, accountKey, ...range });
  const [paymentRows, storeRows, reasons, linkPaymentIds, stuckPayments, stuckStore, branches, hooks] = await Promise.all([
    Payment.aggregate(paymentGroupStages(payment)),
    EcommercePaymentAttempt.aggregate(storeGroupStages(store)),
    failureReasons({ paymentMatch: payment, storeMatch: store }),
    PaymentLink.distinct("paymentId", { tenantId, paymentId: { $type: "string" }, updatedAt: { $gte: range.start } }),
    Payment.countDocuments({ ...payment, createdAt: { $gte: range.start, $lt: new Date(now - STUCK_PENDING_MINUTES * 60_000) }, status: "PENDING" }),
    EcommercePaymentAttempt.countDocuments({ ...store, createdAt: { $gte: range.start, $lt: new Date(now - STUCK_PENDING_MINUTES * 60_000) }, status: { $in: STORE_PENDING } }),
    Branch.find({ tenantId }).select("_id name").lean(),
    webhookProblems(now, tenantId),
  ]);
  // Payment-link checkouts are scheme payments too; split them out for the source breakdown.
  const linkRows = linkPaymentIds.length
    ? await Payment.aggregate(paymentGroupStages({ ...payment, _id: { $in: linkPaymentIds } }))
    : [];

  const totals = empty();
  const scheme = empty();
  const links = empty();
  const storeTotals = empty();
  const byAccount = new Map();
  const daily = new Map();
  for (const row of paymentRows) add(scheme, row);
  for (const row of linkRows) add(links, row);
  for (const row of storeRows) add(storeTotals, row);
  for (const row of [...paymentRows, ...storeRows]) {
    add(totals, row);
    const account = normalizeGatewayAccountKey(row._id.account);
    add(byAccount.get(account) ?? byAccount.set(account, empty()).get(account), row);
    add(daily.get(row._id.day) ?? daily.set(row._id.day, empty()).get(row._id.day), row);
  }
  const app = {
    attempts: scheme.attempts - links.attempts,
    success: scheme.success - links.success,
    failed: scheme.failed - links.failed,
    pending: scheme.pending - links.pending,
    collectedPaise: scheme.collectedPaise - links.collectedPaise,
  };
  const branchNames = new Map(branches.map((b) => [b._id, b.name]));
  const dayRows = [...daily.entries()].map(([day, row]) => ({ day, ...row }));
  return {
    range: { from: range.from, to: range.to },
    totals: withRate(totals),
    bySource: [
      { source: "APP", label: "Scheme payments in the app", ...withRate(app) },
      { source: "LINK", label: "Payment links", ...withRate(links) },
      { source: "STORE", label: "Online store", ...withRate(storeTotals) },
    ],
    byAccount: [...byAccount.entries()]
      .map(([accountKey, row]) => ({ accountKey, label: gatewayAccountLabel(accountKey, branchNames), ...withRate(row) }))
      .sort((a, b) => b.attempts - a.attempts),
    daily: fillDays(range, daily),
    failureReasons: reasons,
    stuckPending: { count: stuckPayments + stuckStore, olderThanMinutes: STUCK_PENDING_MINUTES },
    webhooks: hooks.get(tenantId) ?? { signatureFailed: 0, failed: 0 },
    alerts: [...paymentAlerts(dayRows, { now }), webhookAlert(hooks.get(tenantId))].filter(Boolean),
  };
}

function fillDays(range, daily) {
  const days = [];
  for (let t = Date.parse(`${range.from}T00:00:00Z`); t <= Date.parse(`${range.to}T00:00:00Z`); t += DAY_MS) {
    const day = new Date(t).toISOString().slice(0, 10);
    days.push({ day, ...withRate(daily.get(day) ?? empty()) });
  }
  return days;
}

/**
 * Alerts for one jeweller from per-day rows: a low success rate over the range (≥ 20 decided
 * attempts) or a drop in the last day vs the days before (≥ 10 decided in the last day).
 */
export function paymentAlerts(dailyRows, { now = new Date() } = {}) {
  const alerts = [];
  const total = dailyRows.reduce((acc, row) => add(acc, row), empty());
  const overall = withRate(total);
  if (overall.successRate != null && total.success + total.failed >= 20 && overall.successRate < 50) {
    alerts.push({ code: "LOW_SUCCESS_RATE", message: `Only ${overall.successRate}% of online payments succeeded in this period.` });
  }
  const today = new Date(now.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);
  const last = withRate(dailyRows.filter((row) => row.day === today).reduce((acc, row) => add(acc, row), empty()));
  const before = withRate(dailyRows.filter((row) => row.day < today).reduce((acc, row) => add(acc, row), empty()));
  if (
    last.successRate != null && before.successRate != null
    && last.success + last.failed >= 10 && before.success + before.failed >= 20
    && last.successRate < before.successRate - 25
  ) {
    alerts.push({ code: "SUCCESS_RATE_DROP", message: `Success rate today is ${last.successRate}%, down from ${before.successRate}%.` });
  }
  return alerts;
}

/** Platform panel: all jewellers, with a row per jeweller and alerts. */
export async function platformOnlinePayments({ from, to, now = new Date() }) {
  const range = reportRange({ from, to }, now);
  const { payment, store } = matches({ ...range });
  const [paymentRows, storeRows, hooks] = await Promise.all([
    Payment.aggregate(paymentGroupStages(payment)),
    EcommercePaymentAttempt.aggregate(storeGroupStages(store)),
    webhookProblems(now),
  ]);
  const totals = empty();
  const daily = new Map();
  const perTenant = new Map();
  for (const row of [...paymentRows, ...storeRows]) {
    add(totals, row);
    add(daily.get(row._id.day) ?? daily.set(row._id.day, empty()).get(row._id.day), row);
    const entry = perTenant.get(row._id.tenantId) ?? perTenant.set(row._id.tenantId, { totals: empty(), days: new Map() }).get(row._id.tenantId);
    add(entry.totals, row);
    add(entry.days.get(row._id.day) ?? entry.days.set(row._id.day, empty()).get(row._id.day), row);
  }
  for (const tenantId of hooks.keys()) {
    if (!perTenant.has(tenantId)) perTenant.set(tenantId, { totals: empty(), days: new Map() });
  }
  const tenants = await Tenant.find({ _id: { $in: [...perTenant.keys()] } }).select("_id name code").lean();
  const tenantInfo = new Map(tenants.map((t) => [t._id, t]));
  const rows = [...perTenant.entries()].map(([tenantId, entry]) => {
    const dayRows = [...entry.days.entries()].map(([day, row]) => ({ day, ...row }));
    return {
      tenantId,
      name: tenantInfo.get(tenantId)?.name ?? tenantId,
      tenantCode: tenantInfo.get(tenantId)?.code ?? null,
      ...withRate(entry.totals),
      webhooks: hooks.get(tenantId) ?? { signatureFailed: 0, failed: 0 },
      alerts: [...paymentAlerts(dayRows, { now }), webhookAlert(hooks.get(tenantId))].filter(Boolean),
    };
  }).sort((a, b) => b.attempts - a.attempts);
  return {
    range: { from: range.from, to: range.to },
    totals: withRate(totals),
    daily: fillDays(range, daily),
    tenants: rows,
    alerts: rows.flatMap((row) => row.alerts.map((alert) => ({ ...alert, tenantId: row.tenantId, name: row.name }))),
  };
}
