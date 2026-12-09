import { withTransaction } from "../lib/transaction.js";
import { storedGatewayCredentialsOrNull } from "../lib/phonepe-gateway-account.js";
import { checkoutReconcileFilter } from "../lib/checkout-reconcile-filter.js";
import { upsertOperationalAlert } from "../lib/operational-alert.js";
import { AlertType } from "../constants/enums.js";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import {
  EcommercePaymentAttemptOperationalStatus,
} from "../constants/enums.js";
import { isPhonePeOrderNotFound, phonePeProvider } from "../integrations/phonepe.provider.js";
import { randomToken } from "../lib/crypto.js";
import { validatePhonePeCompletedIdentifiers } from "../lib/phonepe-completed-identifiers.js";
import { IDENTITY_CHANGED, attemptIdentity } from "../lib/ecommerce-payment-identity.js";
import { PhonePeOrderStatusKind, normalizePhonePeOrderStatus } from "../lib/phonepe-order-status.js";
import { EcommercePaymentAttempt, Tenant } from "../models/index.js";
import {
  finalizeEcommercePaymentSuccess,
  finalizeEcommercePaymentTerminalFailure,
} from "./ecommerce-payment-finalize.service.js";
import { EcommerceOrder } from "../models/index.js";
import { EcommerceOrderStatus } from "../constants/enums.js";
import { findActivePaymentAttempt } from "../lib/ecommerce-payment-in-flight.js";

const CUSTOMER_VISIBLE_RECONCILE_MIN_MS = 8_000;

function isLiveEcommercePaymentAttempt(attempt) {
  if (!attempt?.providerOrderId) return false;
  if (String(attempt.provider ?? "").toUpperCase() === "MOCK") return false;
  return true;
}

export async function maybeReconcileLiveEcommercePaymentAttempt(attempt, { at = new Date() } = {}) {
  if (!attempt || !isLiveEcommercePaymentAttempt(attempt)) return { reconciled: false };
  if (!["PENDING", "INITIATED"].includes(attempt.status)) return { reconciled: false };
  const lastAt = attempt.gatewayLastReconcileAt
    ? new Date(attempt.gatewayLastReconcileAt).getTime()
    : 0;
  if (lastAt && at.getTime() - lastAt < CUSTOMER_VISIBLE_RECONCILE_MIN_MS) {
    return { reconciled: false, skipped: "THROTTLED" };
  }
  const result = await reconcileEcommercePaymentAttempt(attempt, { at });
  return { reconciled: true, result };
}

export async function refreshEcommerceOrderFromPhonePe({ tenantId, customerId, orderId }) {
  const order = await EcommerceOrder.findOne({ _id: orderId, tenantId, customerId }).lean();
  if (!order || order.status === EcommerceOrderStatus.PAID) return order;
  const active = await findActivePaymentAttempt(tenantId, orderId);
  if (active && isLiveEcommercePaymentAttempt(active)) {
    await maybeReconcileLiveEcommercePaymentAttempt(active, { at: new Date() });
  }
  return EcommerceOrder.findOne({ _id: orderId, tenantId, customerId }).lean();
}

function staleCutoffMs() {
  return env.PHONEPE_RECONCILE_STALE_SECONDS ?? 900;
}

function batchSize() {
  return env.ECOMMERCE_PAYMENT_RECONCILE_BATCH_SIZE ?? 50;
}

function leaseMs() {
  return env.ECOMMERCE_PAYMENT_RECONCILE_LEASE_MS ?? 120_000;
}

function maxAttempts() {
  return env.ECOMMERCE_PAYMENT_RECONCILE_MAX_ATTEMPTS ?? 12;
}

function backoffNextAt(attempts) {
  const baseSec = Math.min(3600, 60 * 2 ** Math.min(attempts, 6));
  const jitterSec = Math.floor(Math.random() * Math.min(30, Math.max(1, baseSec)));
  return new Date(Date.now() + (baseSec + jitterSec) * 1000);
}

function buildLeaseToken(attemptId) {
  return `ecrec_${attemptId}_${randomToken(8)}`;
}

export async function claimEcommercePaymentAttemptForReconcile(attemptId, at = new Date()) {
  const leaseOwner = buildLeaseToken(attemptId);
  const leaseExpires = new Date(at.getTime() + leaseMs());
  return EcommercePaymentAttempt.findOneAndUpdate(
    {
      _id: attemptId,
      status: { $in: ["PENDING", "INITIATED"] },
      $and: [
        {
          $or: [
            { gatewayReconcileLeaseExpiresAt: { $lte: at } },
            { gatewayReconcileLeaseExpiresAt: null },
            { gatewayReconcileLeaseExpiresAt: { $exists: false } },
          ],
        },
        {
          $or: [
            { gatewayReconcileNextAt: { $lte: at } },
            { gatewayReconcileNextAt: null },
            { gatewayReconcileNextAt: { $exists: false } },
          ],
        },
      ],
    },
    {
      $set: {
        gatewayReconcileLeaseOwner: leaseOwner,
        gatewayReconcileLeaseExpiresAt: leaseExpires,
      },
    },
    { new: true },
  ).lean();
}

export async function reconcileEcommercePaymentAttempt(attemptRow, { at = new Date(), leaseOwner } = {}) {
  const tenant = await Tenant.findById(attemptRow.tenantId).select("+integrationSecrets").lean();
  if (!tenant) {
    await recordReconcileProgress(attemptRow, { leaseOwner, at, outcome: "TENANT_MISSING" });
    return { outcome: "TENANT_MISSING" };
  }
  const credentials = await storedGatewayCredentialsOrNull(tenant, attemptRow, "EcommercePaymentAttempt");
  const merchantOrderId = attemptRow.merchantOrderId ?? attemptRow._id;
  // The answer below is about this identity; finalizers refuse to apply it to any other.
  const expectedIdentity = attemptIdentity(attemptRow);
  let statusPayload;
  try {
    statusPayload = await phonePeProvider.getOrderStatus(
      merchantOrderId,
      credentials,
      attemptRow.tenantId,
    );
  } catch (error) {
    logger.warn(
      { attemptId: attemptRow._id, orderId: attemptRow.orderId, err: error?.message },
      "Ecommerce payment reconcile status poll failed",
    );
    await recordReconcileProgress(attemptRow, {
      leaseOwner,
      outcome: "POLL_FAILED",
      at,
      errorMessage: error?.message,
    });
    // PhonePe's definite "no such order" is kept apart from a transport error or timeout.
    return { outcome: "POLL_FAILED", ...(isPhonePeOrderNotFound(error) ? { orderNotFound: true } : {}) };
  }
  const normalized = normalizePhonePeOrderStatus(statusPayload);
  if (normalized.kind === PhonePeOrderStatusKind.COMPLETED) {
    const verified = validatePhonePeCompletedIdentifiers({
      merchantOrderId,
      normalized: {
        transactionId: normalized.transactionId,
        amount: normalized.amount ?? attemptRow.amountPaise,
      },
    });
    if (!verified.ok) {
      await recordReconcileProgress(attemptRow, { leaseOwner, at, outcome: "INVALID_COMPLETED", errorMessage: verified.code });
      return { outcome: "INVALID_COMPLETED", code: verified.code };
    }
    const result = await finalizeEcommercePaymentSuccess({
      tenantId: attemptRow.tenantId,
      merchantOrderId,
      transactionId: verified.transactionId,
      amountPaise: verified.amountPaise,
      currency: attemptRow.currency ?? "INR",
      providerPayload: statusPayload,
      webhookEventId: null,
      source: "RECONCILE",
      expectedIdentity,
    });
    if (result.outcome === IDENTITY_CHANGED) {
      await releaseReconcileLease(attemptRow._id, leaseOwner);
      return result;
    }
    const latest = await EcommercePaymentAttempt.findById(attemptRow._id).select("status").lean();
    if (latest && !["SUCCEEDED", "FAILED"].includes(latest.status)) {
      await recordReconcileProgress(attemptRow, { leaseOwner, at, outcome: result.outcome ?? "UNRESOLVED" });
    } else await releaseReconcileLease(attemptRow._id, leaseOwner);
    return result;
  }
  if (normalized.kind === PhonePeOrderStatusKind.TERMINAL_FAILED) {
    const result = await finalizeEcommercePaymentTerminalFailure({
      tenantId: attemptRow.tenantId,
      merchantOrderId,
      transactionId: normalized.transactionId,
      providerPayload: statusPayload,
      webhookEventId: null,
      reason: "RECONCILE_TERMINAL_FAILURE",
      expectedIdentity,
    });
    if (result.outcome === IDENTITY_CHANGED) {
      await releaseReconcileLease(attemptRow._id, leaseOwner);
      return result;
    }
    const latest = await EcommercePaymentAttempt.findById(attemptRow._id).select("status").lean();
    if (latest && !["SUCCEEDED", "FAILED"].includes(latest.status)) {
      await recordReconcileProgress(attemptRow, { leaseOwner, at, outcome: result.outcome ?? "UNRESOLVED" });
    } else await releaseReconcileLease(attemptRow._id, leaseOwner);
    return result;
  }
  await recordReconcileProgress(attemptRow, {
    leaseOwner,
    outcome: "STILL_PENDING",
    at,
    providerState: normalized.kind,
  });
  return { outcome: "STILL_PENDING", providerState: normalized.state };
}

async function releaseReconcileLease(attemptId, leaseOwner) {
  if (!leaseOwner) return;
  await EcommercePaymentAttempt.updateOne(
    { _id: attemptId, gatewayReconcileLeaseOwner: leaseOwner },
    {
      $set: {
        gatewayReconcileLeaseOwner: null,
        gatewayReconcileLeaseExpiresAt: null,
        operationalStatus: EcommercePaymentAttemptOperationalStatus.NORMAL,
      },
    },
  );
}

async function recordReconcileProgress(attemptRow, { leaseOwner, outcome, at, errorMessage, providerState }) {
  const attempts = (attemptRow.gatewayReconcileAttempts ?? 0) + 1;
  const stuck = attempts >= maxAttempts();
  return withTransaction(async (session) => {
  const progressed = await EcommercePaymentAttempt.updateOne(
    {
      _id: attemptRow._id,
      status: { $in: ["PENDING", "INITIATED"] },
      ...(leaseOwner ? { gatewayReconcileLeaseOwner: leaseOwner } : {}),
    },
    {
      $set: {
        gatewayReconcileAttempts: attempts,
        gatewayLastReconcileAt: at,
        gatewayLastReconcileOutcome: outcome,
        gatewayReconcileNextAt: stuck ? null : backoffNextAt(attempts),
        gatewayReconcileLeaseOwner: null,
        gatewayReconcileLeaseExpiresAt: null,
        // Progress may overwrite operationalStatus below, so first keep the evidence that initiation
        // may have reached the provider (attempts that were marked before the field existed).
        ...(attemptRow.operationalStatus === EcommercePaymentAttemptOperationalStatus.INITIATION_UNCERTAIN
          && !attemptRow.initiationUncertainAt
          ? { initiationUncertainAt: at }
          : {}),
        operationalStatus: stuck
          ? EcommercePaymentAttemptOperationalStatus.STUCK_RECONCILE
          : EcommercePaymentAttemptOperationalStatus.AWAITING_PROVIDER,
        ...(errorMessage ? { failureReason: String(errorMessage).slice(0, 120) } : {}),
        ...(providerState ? { providerPayload: { lastProviderState: providerState } } : {}),
      },
      $inc: { version: 1 },
    },
    { session },
  );
  if (stuck && progressed.modifiedCount === 1) await upsertOperationalAlert({ tenantId: attemptRow.tenantId,
    session, type: AlertType.GATEWAY_RECONCILE_EXHAUSTED, entityId: attemptRow._id,
    title: "Checkout reconciliation exhausted", message: "Provider outcome remains unresolved. Review before permitting another charge.",
    metadata: { orderId: attemptRow.orderId, bookingId: attemptRow.bookingId, paymentAttemptId: attemptRow._id, attempts, outcome } });

  });
}

export async function runEcommercePaymentReconcile(at = new Date()) {
  const cutoff = new Date(at.getTime() - staleCutoffMs() * 1000);
  const rows = await EcommercePaymentAttempt.find({
    // Order and booking attempts are scanned together; the finalizer routes each by owner.
    ...checkoutReconcileFilter({ at, cutoff, maxAttempts: maxAttempts() }),
  })
    .sort({ gatewayReconcileNextAt: 1, updatedAt: 1 })
    .limit(batchSize())
    .lean();
  const summary = { scanned: rows.length, outcomes: {} };
  for (const row of rows) {
    const claimed = await claimEcommercePaymentAttemptForReconcile(row._id, at);
    if (!claimed) {
      summary.outcomes.LEASE_NOT_ACQUIRED = (summary.outcomes.LEASE_NOT_ACQUIRED ?? 0) + 1;
      continue;
    }
    const result = await reconcileEcommercePaymentAttempt(claimed, {
      at,
      leaseOwner: claimed.gatewayReconcileLeaseOwner,
    });
    const key = result.outcome ?? "UNKNOWN";
    summary.outcomes[key] = (summary.outcomes[key] ?? 0) + 1;
  }
  return summary;
}
