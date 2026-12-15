import { MessageType } from "../constants/enums.js";
import { moneyRef } from "./money.js";

function planLabel(scheme) {
  return (
    scheme?.planSnapshot?.displayName
    ?? scheme?.planSnapshot?.name
    ?? scheme?.enrollmentNumber
    ?? "your scheme"
  );
}

/** Build FCM notification title/body/data for a queued message row. */
export function buildPushPayload({ message, scheme, payment, tenant }) {
  const jeweller = tenant?.displayName ?? tenant?.name ?? "Your jeweller";
  const label = planLabel(scheme);
  const enr = scheme?.enrollmentNumber;
  const type = message.type;
  let title = "Update from your jeweller";
  let body = "Tap to view details in the app.";
  let deepLink = scheme?._id ? `/schemes/${scheme._id}` : "/home";

  switch (type) {
    case MessageType.PAYMENT_SUCCESS: {
      const amount = payment ? moneyRef(payment.amountPaise).amountDisplay : null;
      title = "Payment received";
      body = amount
        ? `${amount} was credited to ${label}${enr ? ` (${enr})` : ""}.`
        : `Your payment to ${label} was successful.`;
      if (payment?._id) deepLink = `/payments/${payment._id}`;
      break;
    }
    case MessageType.PAYMENT_DUE:
      if (message.templateParams?.firstPayment) {
        title = "First payment reminder";
        body = `Complete your first payment for ${label} to activate your scheme.`;
      } else if (message.templateParams?.cycleKey) {
        title = "Contribution deadline";
        body = `You have an outstanding contribution for ${label}. Pay by ${message.templateParams.dueDate}.`;
      } else {
        title = message.templateParams?.pushKind === "FLEX_NUDGE" ? "Contribution reminder" : "Instalment due";
        body = enr
          ? `Your next instalment for ${label} (${enr}) is due. Pay securely from the app.`
          : `Your next instalment for ${label} is due. Pay securely from the app.`;
      }
      if (scheme?._id) deepLink = `/schemes/${scheme._id}`;
      break;
    case MessageType.PAYMENT_OVERDUE:
      if (message.templateParams?.firstPayment) {
        title = "First payment reminder";
        body = `Complete your first payment for ${label} to activate your scheme.`;
        if (scheme?._id) deepLink = `/schemes/${scheme._id}`;
        break;
      }
      title = "Payment overdue";
      body = enr
        ? `An instalment for ${label} (${enr}) is overdue. Please pay at your earliest convenience.`
        : `An instalment for ${label} is overdue. Please pay at your earliest convenience.`;
      if (scheme?._id) deepLink = `/schemes/${scheme._id}`;
      break;
    case MessageType.SCHEME_JOINED:
      title = "Scheme enrolled";
      body = enr
        ? `You are enrolled in ${label}. Your scheme number is ${enr}.`
        : `You are enrolled in ${label}.`;
      break;
    case MessageType.SCHEME_GOLD_BONUS_CREDITED:
      title = "Gold bonus credited";
      body = `A scheduled gold bonus was posted for ${label}.`;
      if (scheme?._id) deepLink = `/schemes/${scheme._id}`;
      break;
    case MessageType.SCHEME_MATURED:
      title = "Scheme matured";
      body = `${label} has reached maturity. View your scheme for redemption options.`;
      break;
    case MessageType.SCHEME_CLOSED:
      title = "Scheme closed";
      body = `${label} is now closed. Your passbook and receipts remain available in the app.`;
      break;
    case MessageType.FLEXI_LOCK_APPLIED:
      title = "Monthly cap locked";
      body = `Your flexible phase has ended and your monthly cap for ${label} is now locked.`;
      break;
    case MessageType.MANUAL_PUSH:
    case MessageType.ECOMMERCE_PRODUCT_PROMOTION:
    case MessageType.ECOMMERCE_CATEGORY_PROMOTION:
    case MessageType.ECOMMERCE_NEW_ARRIVAL:
    case MessageType.ECOMMERCE_OFFER:
    case MessageType.SCHEME_GOLD_RATE_UPDATED:
    case MessageType.ECOMMERCE_GOLD_RATE_UPDATED:
      title = String(message.templateParams?.title ?? title);
      body = String(message.templateParams?.body ?? body);
      deepLink = String(
        message.templateParams?.deepLink
          ?? (type === MessageType.SCHEME_GOLD_RATE_UPDATED ? "/gold-rate/current" : "/shop"),
      );
      break;
    case MessageType.ECOMMERCE_ORDER_CONFIRMED:
    case MessageType.ECOMMERCE_PAYMENT_FAILED:
    case MessageType.ECOMMERCE_PAYMENT_EXPIRED:
    case MessageType.ECOMMERCE_REFUND_COMPLETED:
    case MessageType.ECOMMERCE_FULFILMENT_UPDATE:
    case MessageType.ECOMMERCE_PICKUP_CODE_RELEASED:
    case MessageType.ECOMMERCE_CANCELLATION_UPDATE:
    case MessageType.ECOMMERCE_COD_UPDATE:
    case MessageType.ECOMMERCE_BOOKING_UPDATE:
      title = String(message.templateParams?.title ?? "Shop order update");
      body = String(message.templateParams?.body ?? "Open your order in the shop.");
      deepLink = String(
        message.templateParams?.deepLink
          ?? (message.templateParams?.bookingId
            ? `/shop/booking/${message.templateParams.bookingId}`
            : message.templateParams?.orderId
              ? `/shop/order/${message.templateParams.orderId}`
              : "/shop/orders"),
      );
      break;
    case MessageType.SCHEME_REDEMPTION_HANDOVER_OTP:
      title = String(message.templateParams?.title ?? "Redemption code ready");
      body = String(
        message.templateParams?.body
          ?? "Your handover code is ready. Show it at the counter to complete redemption.",
      );
      deepLink = String(
        message.templateParams?.deepLink
          ?? (message.templateParams?.redemptionId
            ? `/schemes/redemptions/${message.templateParams.redemptionId}/handover-otp`
            : "/schemes"),
      );
      break;
    case MessageType.DIGITAL_METAL_PURCHASE_CREDITED:
    case MessageType.DIGITAL_METAL_PURCHASE_PAYMENT_FAILED:
    case MessageType.DIGITAL_METAL_SELL_EXECUTED:
    case MessageType.DIGITAL_METAL_PAYOUT_UPDATE:
    case MessageType.DIGITAL_METAL_REDEMPTION_UPDATE:
    case MessageType.DIGITAL_METAL_DOCUMENT_READY:
    case MessageType.GOLD_LEASE_STARTED:
    case MessageType.GOLD_LEASE_RETURN_CREDITED:
    case MessageType.GOLD_LEASE_MATURED:
    case MessageType.GOLD_LEASE_CLOSED:
      title = String(message.templateParams?.title ?? "Digital metals update");
      body = String(message.templateParams?.body ?? "Open digital metals in the app.");
      deepLink = String(message.templateParams?.deepLink ?? "/digital-metals");
      break;
    default:
      break;
  }

  const data = {
    messageId: message._id,
    messageType: type,
    schemeId: scheme?._id ?? message.schemeId ?? "",
    paymentId: payment?._id ?? message.templateParams?.paymentId ?? "",
    paymentMode: payment?.mode ?? "",
    productId: String(message.templateParams?.productId ?? ""),
    categoryId: String(message.templateParams?.categoryId ?? ""),
    promotionKind: String(message.templateParams?.promotionKind ?? ""),
    campaignBusinessKey: String(message.templateParams?.campaignBusinessKey ?? ""),
    deepLink,
    jewellerName: jeweller,
    rateId: String(message.templateParams?.rateId ?? ""),
    rateSource: String(message.templateParams?.rateSource ?? ""),
    purity: String(message.templateParams?.purity ?? ""),
    ratePerGramPaise: String(message.templateParams?.ratePerGramPaise ?? ""),
    schemeEffectiveDate: String(message.templateParams?.schemeEffectiveDate ?? ""),
    effectiveAt: String(message.templateParams?.effectiveAt ?? ""),
    branchId: String(message.templateParams?.branchId ?? ""),
    ...(message.templateParams?.leaseId ? { leaseId: String(message.templateParams.leaseId) } : {}),
  };

  return {
    title,
    body,
    data,
  };
}
