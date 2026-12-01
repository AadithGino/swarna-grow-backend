import { IdempotencyRecord } from "../models/index.js";
import { sha256 } from "../lib/crypto.js";
import { AppError } from "../lib/app-error.js";
import { createId } from "../lib/ids.js";
import { idempotencyEndpointsCompatible } from "../lib/idempotency-endpoint.js";

const LEASE_MS = 5 * 60_000;
const stable = (value) => { if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`; if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`; return JSON.stringify(value); };

export function hashIdempotencyBody(body) {
  return sha256(stable(body ?? {}));
}

/**
 * Rejections that depend on state which can change (open checkout, cycle room, rate, tenant switches).
 * They had no side effects, so the same key runs again instead of replaying the old answer.
 */
const RETRYABLE_REJECTION_CODES = new Set([
  "PAYMENT_INIT_FAILED",
  "PAYMENT_INITIATION_UNCERTAIN",
  "PAYMENT_GATEWAY_UNAUTHORIZED",
  "PAYMENT_GATEWAY_NOT_CONFIGURED",
  "PAYMENT_CHECKOUT_OPEN",
  "PAYMENT_LINK_BUSY",
  "PAYMENT_POSITION_CHANGED",
  "PAYMENT_COUNT_LIMIT_REACHED",
  "CURRENT_CYCLE_CAP_REACHED",
  "CURRENT_CYCLE_INCOMPLETE",
  "AMOUNT_ABOVE_MAXIMUM",
  "AMOUNT_BELOW_MINIMUM",
  "AMOUNT_LEAVES_SMALL_REMAINDER",
  "INVALID_PAYMENT_AMOUNT",
  "GOLD_RATE_NOT_SET",
  "VERSION_CONFLICT",
  "CUSTOMER_PAYMENTS_DISABLED",
  "CUSTOMER_APP_VIEW_ONLY",
  "PLATFORM_CAPABILITY_DISABLED",
]);

function isRetryableRejectedRecord(record) {
  if (record?.state !== "COMPLETED") return false;
  if (!(record.responseStatus >= 400 && record.responseStatus < 500)) return false;
  return RETRYABLE_REJECTION_CODES.has(record.responseBody?.error?.code);
}

async function resolveExistingIdempotencyRecord({ tenantId, actorId, endpoint, key, bodyHash }) {
  const exact = await IdempotencyRecord.findOne({ tenantId, actorId, endpoint, key });
  if (exact) return exact;
  const siblings = await IdempotencyRecord.find({ tenantId, actorId, key });
  if (!siblings.length) return null;
  for (const row of siblings) {
    if (row.bodyHash !== bodyHash) {
      throw new AppError("IDEMPOTENCY_KEY_REUSED", "This idempotency key was already used with a different request.", 409);
    }
  }
  const compatible = siblings.filter((row) => idempotencyEndpointsCompatible(row.endpoint, endpoint));
  if (!compatible.length) {
    throw new AppError("IDEMPOTENCY_KEY_REUSED", "This idempotency key was already used on a different resource.", 409);
  }
  if (compatible.length > 1) {
    throw new AppError("IDEMPOTENCY_KEY_REUSED", "This idempotency key has conflicting idempotency records.", 409);
  }
  return compatible[0];
}

async function handleExistingIdempotencyRecord(record, { tenantId, actorId, endpoint, key, bodyHash, leaseOwner, leaseExpiresAt }) {
  if (record.bodyHash !== bodyHash) {
    if (record.state === "COMPLETED" && record.responseStatus >= 400 && record.responseStatus < 500) {
      const removed = await IdempotencyRecord.deleteOne({
        _id: record._id,
        state: "COMPLETED",
        responseStatus: { $gte: 400, $lt: 500 },
      });
      if (removed.deletedCount) {
        const replaced = await IdempotencyRecord.create({
          tenantId,
          actorId,
          endpoint,
          key,
          bodyHash,
          leaseOwner,
          leaseExpiresAt,
          heartbeatAt: new Date(),
          expiresAt: new Date(Date.now() + 86_400_000),
        });
        return { record: replaced, replay: false };
      }
    }
    throw new AppError("IDEMPOTENCY_KEY_REUSED", "This idempotency key was already used with a different request.", 409);
  }
  if (record.state === "PROCESSING") {
    if (record.leaseExpiresAt && record.leaseExpiresAt < new Date()) {
      const claimed = await IdempotencyRecord.findOneAndUpdate(
        { _id: record._id, state: "PROCESSING", leaseExpiresAt: { $lt: new Date() } },
        { $set: { leaseOwner, leaseExpiresAt, heartbeatAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000), endpoint } },
        { new: true },
      );
      if (claimed) return { record: claimed, replay: false };
    }
    throw new AppError("REQUEST_IN_PROGRESS", "An identical request is already being processed.", 409);
  }
  if (isRetryableRejectedRecord(record)) {
    await IdempotencyRecord.deleteOne({ _id: record._id, state: "COMPLETED", responseStatus: record.responseStatus });
    const repaired = await IdempotencyRecord.create({
      tenantId,
      actorId,
      endpoint,
      key,
      bodyHash,
      leaseOwner,
      leaseExpiresAt,
      heartbeatAt: new Date(),
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    return { record: repaired, replay: false };
  }
  if (record.endpoint !== endpoint) {
    await IdempotencyRecord.updateOne({ _id: record._id }, { $set: { endpoint } });
    record.endpoint = endpoint;
  }
  return { record, replay: true };
}

export async function beginIdempotency({ tenantId, actorId, endpoint, key, body }) {
  const bodyHash = sha256(stable(body ?? {}));
  const leaseOwner = createId("lease");
  const leaseExpiresAt = new Date(Date.now() + LEASE_MS);
  const lookupContext = { tenantId, actorId, endpoint, key, bodyHash, leaseOwner, leaseExpiresAt };

  const existing = await resolveExistingIdempotencyRecord(lookupContext);
  if (existing) return handleExistingIdempotencyRecord(existing, lookupContext);

  try {
    const record = await IdempotencyRecord.create({ tenantId, actorId, endpoint, key, bodyHash, leaseOwner, leaseExpiresAt, heartbeatAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000) });
    return { record, replay: false };
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const record = await IdempotencyRecord.findOne({ tenantId, actorId, endpoint, key });
    if (!record) {
      const raced = await resolveExistingIdempotencyRecord(lookupContext);
      if (raced) return handleExistingIdempotencyRecord(raced, lookupContext);
      throw error;
    }
    return handleExistingIdempotencyRecord(record, lookupContext);
  }
}
export async function renewIdempotencyLease(record) { if (record) await IdempotencyRecord.updateOne({ _id: record._id, state: "PROCESSING", leaseOwner: record.leaseOwner }, { $set: { heartbeatAt: new Date(), leaseExpiresAt: new Date(Date.now() + LEASE_MS) } }); }
export async function completeIdempotency(record, responseStatus, responseBody) { await IdempotencyRecord.updateOne({ _id: record._id, state: "PROCESSING", leaseOwner: record.leaseOwner }, { $set: { state: "COMPLETED", responseStatus, responseBody }, $unset: { leaseOwner: "", leaseExpiresAt: "" } }); }
export async function abandonIdempotency(record) { if (record) await IdempotencyRecord.deleteOne({ _id: record._id, state: "PROCESSING", leaseOwner: record.leaseOwner }); }
