import { createHash } from "node:crypto";
import { env } from "../config/env.js";
import { resolvePhonePeCredentials } from "../integrations/phonepe.provider.js";
import {
  DigitalMetalBuyPaymentAttempt,
  DigitalMetalRedemptionPaymentAttempt,
  EcommercePaymentAttempt,
  Payment,
  PaymentIntent,
  PaymentLink,
  PaymentRefund,
  Tenant,
} from "../models/index.js";

/** PhonePe dashboard event names → callback types the worker already settles. */
export const PHONEPE_EVENT_TO_CALLBACK_TYPE = Object.freeze({
  "checkout.order.completed": "CHECKOUT_ORDER_COMPLETED",
  "checkout.order.failed": "CHECKOUT_ORDER_FAILED",
  "checkout.transaction.attempt.failed": "CHECKOUT_TRANSACTION_ATTEMPT_FAILED",
  "pg.order.completed": "PG_ORDER_COMPLETED",
  "pg.order.failed": "PG_ORDER_FAILED",
  "pg.refund.completed": "PG_REFUND_COMPLETED",
  "pg.refund.failed": "PG_REFUND_FAILED",
  "pg.refund.accepted": "PG_REFUND_ACCEPTED",
});

export function phonePeAuthorizationDigest(username, password) {
  return createHash("sha256").update(`${username}:${password}`).digest("hex");
}

export function phonePeAuthorizationMatches(authorization, username, password) {
  if (!username || !password) return false;
  const expected = phonePeAuthorizationDigest(username, password);
  const received = String(authorization ?? "")
    .trim()
    .replace(/^SHA256\s+/i, "")
    .trim();
  if (!received || received.length !== expected.length) return false;
  return received.toLowerCase() === expected.toLowerCase();
}

export function callbackTypeForPhonePeEvent(event) {
  const key = String(event ?? "").trim();
  if (!key) return null;
  return PHONEPE_EVENT_TO_CALLBACK_TYPE[key] ?? PHONEPE_EVENT_TO_CALLBACK_TYPE[key.toLowerCase()] ?? null;
}

/** Accept the SDK `{ type, payload }` body and the dashboard `{ event, payload }` body. */
export function normalizePhonePeCallbackBody(parsed) {
  if (!parsed || typeof parsed !== "object" || !parsed.payload || typeof parsed.payload !== "object") {
    return null;
  }
  if (parsed.type !== undefined && parsed.type !== null && String(parsed.type).trim() !== "") {
    const fromEventName = callbackTypeForPhonePeEvent(parsed.type);
    return { type: fromEventName ?? parsed.type, payload: parsed.payload };
  }
  const type = callbackTypeForPhonePeEvent(parsed.event);
  if (!type) return null;
  return { type, payload: parsed.payload };
}

export function phonePeCallbackLookupIds(payload = {}) {
  const values = [
    payload.merchantOrderId,
    payload.originalMerchantOrderId,
    payload.orderId,
    payload.merchantRefundId,
    payload.refundId,
  ];
  return [...new Set(values.map((value) => String(value ?? "").trim()).filter(Boolean))];
}

export async function resolveSharedPhonePeWebhookCredentials() {
  const username = String(env.PHONEPE_SHARED_WEBHOOK_USERNAME ?? "").trim();
  const password = String(env.PHONEPE_SHARED_WEBHOOK_PASSWORD ?? "").trim();
  if (username && password) return { username, password };
  const tenant = await Tenant.findOne({
    status: "ACTIVE",
    "integrationSecrets.phonepe.environment": "SANDBOX",
    "integrationSecrets.phonepe.webhookUsername": { $nin: [null, ""] },
  }).select("+integrationSecrets").lean();
  const credentials = resolvePhonePeCredentials(tenant);
  if (!credentials?.webhookUsername || !credentials?.webhookPassword) return null;
  return { username: credentials.webhookUsername, password: credentials.webhookPassword };
}

async function tenantIdFrom(model, filter) {
  const row = await model.findOne(filter).select("tenantId").lean();
  return row?.tenantId ?? null;
}

/** One sandbox merchant serves every jeweller. The order id in the callback selects the tenant. */
export async function resolveTenantIdForPhonePeCallback(payload = {}) {
  const ids = phonePeCallbackLookupIds(payload);
  if (!ids.length) return null;
  const lookups = [
    () => tenantIdFrom(PaymentIntent, { $or: [{ _id: { $in: ids } }, { providerOrderId: { $in: ids } }] }),
    () => tenantIdFrom(PaymentLink, { _id: { $in: ids } }),
    () => tenantIdFrom(Payment, {
      $or: [
        { gatewayMerchantOrderId: { $in: ids } },
        { providerTransactionId: { $in: ids } },
      ],
    }),
    () => tenantIdFrom(EcommercePaymentAttempt, {
      $or: [
        { _id: { $in: ids } },
        { merchantOrderId: { $in: ids } },
        { providerOrderId: { $in: ids } },
      ],
    }),
    () => tenantIdFrom(DigitalMetalBuyPaymentAttempt, {
      $or: [{ merchantOrderId: { $in: ids } }, { providerOrderId: { $in: ids } }, { _id: { $in: ids } }],
    }),
    () => tenantIdFrom(DigitalMetalRedemptionPaymentAttempt, {
      $or: [{ merchantOrderId: { $in: ids } }, { providerOrderId: { $in: ids } }, { _id: { $in: ids } }],
    }),
    () => tenantIdFrom(PaymentRefund, { providerRefundId: { $in: ids } }),
  ];
  for (const lookup of lookups) {
    const tenantId = await lookup();
    if (tenantId) return tenantId;
  }
  return null;
}
