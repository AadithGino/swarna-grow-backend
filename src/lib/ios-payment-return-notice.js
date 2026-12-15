import { MessageType, PaymentMode } from "../constants/enums.js";

const RETURN_TO_APP_TYPES = new Set([
  MessageType.PAYMENT_SUCCESS,
  MessageType.ECOMMERCE_ORDER_CONFIRMED,
  MessageType.DIGITAL_METAL_PURCHASE_CREDITED,
]);

const GATEWAY_PAYMENT_MODES = new Set([
  PaymentMode.ONLINE_GATEWAY,
  PaymentMode.LEGACY_ONLINE,
]);

export function isIosPlatform(platform) {
  return String(platform ?? "").trim().toLowerCase() === "ios";
}

/**
 * iOS leaves the app for a hosted checkout and does not return on its own.
 * A visible alert is what the customer taps to come back.
 * Scheme pushes only qualify when the payment itself was a gateway payment.
 */
export function iosPaymentReturnNotice({ platform, messageType, paymentMode } = {}) {
  if (!isIosPlatform(platform)) return null;
  if (!RETURN_TO_APP_TYPES.has(messageType)) return null;
  if (messageType === MessageType.PAYMENT_SUCCESS && !GATEWAY_PAYMENT_MODES.has(paymentMode)) {
    return null;
  }
  return {
    title: "Payment successful",
    body: "Tap to go back to the app.",
  };
}
