/**
 * Readable PhonePe details for the admin panel: which merchant account took a payment, its
 * PhonePe ids, how the customer paid, and a plain reason when it failed. Works on the stored
 * `providerPayload`, whose shape varies by source (webhook, status check, our own cancellation).
 */
import { MAIN_GATEWAY_ACCOUNT_KEY, normalizeGatewayAccountKey, parseGatewayAccountKey } from "./phonepe-gateway-account.js";

const OUR_REASONS = {
  CUSTOMER_CANCELLED: "Customer cancelled the payment",
  SUPERSEDED_BY_NEW_CHECKOUT: "Customer started a new payment instead",
  INITIATION_FAILED: "Payment could not be started with PhonePe",
};

const PHONEPE_REASONS = {
  EXPIRED: "Not completed in time (expired)",
  TIMED_OUT: "Not completed in time (expired)",
  PAYMENT_DECLINED: "Declined by the customer's bank",
  AUTHORIZATION_FAILED: "Customer's bank did not approve it",
  INSUFFICIENT_FUNDS: "Insufficient balance",
  USER_CANCELLED: "Customer cancelled the payment",
  TXN_CANCELLED: "Customer cancelled the payment",
  INVALID_VPA: "Invalid UPI ID",
  BANK_DOWN: "Customer's bank was unavailable",
  RISK_DECLINED: "Blocked by PhonePe risk checks",
  INTERNAL_SERVER_ERROR: "PhonePe error",
};

function sources(payload) {
  if (!payload || typeof payload !== "object") return [];
  return [payload.orderStatus, payload.payload, payload.event?.payload, payload].filter((row) => row && typeof row === "object");
}

function lastDetail(source) {
  const details = Array.isArray(source.paymentDetails) ? source.paymentDetails : [];
  return details.find((row) => row?.state === "COMPLETED") ?? details[details.length - 1] ?? null;
}

function humanize(code) {
  const text = String(code).replace(/[_-]+/g, " ").toLowerCase().trim();
  return text ? text[0].toUpperCase() + text.slice(1) : null;
}

/** `{ code, label }` for a failed or cancelled payment, or null. */
export function gatewayFailureReason(payload) {
  if (!payload || typeof payload !== "object") return null;
  if (payload.cancellationReason) {
    const code = String(payload.cancellationReason);
    return { code, label: OUR_REASONS[code] ?? humanize(code) };
  }
  if (payload.initiationError) return { code: "INITIATION_FAILED", label: OUR_REASONS.INITIATION_FAILED };
  for (const source of sources(payload)) {
    const detail = lastDetail(source);
    const code = detail?.errorCode ?? source.errorCode ?? detail?.detailedErrorCode ?? source.detailedErrorCode;
    if (code) return { code: String(code), label: PHONEPE_REASONS[code] ?? humanize(code) };
    if (source.state === "EXPIRED" || source.state === "FAILED") {
      return source.state === "EXPIRED"
        ? { code: "EXPIRED", label: PHONEPE_REASONS.EXPIRED }
        : { code: "FAILED", label: "Failed at PhonePe (no reason given)" };
    }
  }
  return null;
}

/** UPI / card / net banking, as reported by PhonePe. */
export function gatewayPaymentInstrument(payload) {
  for (const source of sources(payload)) {
    const detail = lastDetail(source);
    const mode = detail?.paymentMode ?? detail?.instrument?.type ?? null;
    if (mode) return String(mode).replace(/_/g, " ");
  }
  return null;
}

/** "Main account" or "<Branch> account" from a stored account key. */
export function gatewayAccountLabel(key, branchNameById = new Map()) {
  const normalized = normalizeGatewayAccountKey(key);
  if (normalized === MAIN_GATEWAY_ACCOUNT_KEY) return "Main account";
  const { branchId } = parseGatewayAccountKey(normalized);
  const name = branchId ? branchNameById.get(branchId) : null;
  return name ? `${name} account` : "Branch account";
}

const ONLINE_MODES = new Set(["ONLINE_GATEWAY", "LEGACY_ONLINE"]);

/** The `gateway` block on payment rows; null for cash and other offline payments. */
export function paymentGatewayDto(row, branchNameById) {
  if (!ONLINE_MODES.has(row?.mode) && !row?.gatewayMerchantOrderId && !row?.providerTransactionId) return null;
  const key = normalizeGatewayAccountKey(row.gatewayAccountKey);
  return {
    provider: "PHONEPE",
    accountKey: key,
    accountLabel: gatewayAccountLabel(key, branchNameById),
    merchantOrderId: row.gatewayMerchantOrderId ?? null,
    transactionId: row.providerTransactionId ?? null,
    instrument: gatewayPaymentInstrument(row.providerPayload),
    failureReason: ["FAILED", "REVERSED"].includes(row.status) ? gatewayFailureReason(row.providerPayload) : null,
  };
}
