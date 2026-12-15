import assert from "node:assert/strict";
import test from "node:test";
import { MessageType, PaymentMode } from "../src/constants/enums.js";
import { buildFcmV1Message } from "../src/lib/fcm-message-build.js";
import { iosPaymentReturnNotice } from "../src/lib/ios-payment-return-notice.js";
import { buildPushPayload } from "../src/lib/push-payload.js";

test("iOS gateway payment success asks the customer to tap back into the app", () => {
  const notice = iosPaymentReturnNotice({
    platform: "ios",
    messageType: MessageType.PAYMENT_SUCCESS,
    paymentMode: PaymentMode.ONLINE_GATEWAY,
  });
  assert.deepEqual(notice, {
    title: "Payment successful",
    body: "Tap to go back to the app.",
  });
});

test("cash and Android payments keep the normal receipt push", () => {
  assert.equal(iosPaymentReturnNotice({
    platform: "ios",
    messageType: MessageType.PAYMENT_SUCCESS,
    paymentMode: PaymentMode.CASH,
  }), null);
  assert.equal(iosPaymentReturnNotice({
    platform: "android",
    messageType: MessageType.PAYMENT_SUCCESS,
    paymentMode: PaymentMode.ONLINE_GATEWAY,
  }), null);
  assert.equal(iosPaymentReturnNotice({
    platform: "iOS",
    messageType: MessageType.PAYMENT_DUE,
    paymentMode: PaymentMode.ONLINE_GATEWAY,
  }), null);
});

test("shop and digital-metal checkouts also return iOS customers to the app", () => {
  assert.ok(iosPaymentReturnNotice({
    platform: "ios",
    messageType: MessageType.ECOMMERCE_ORDER_CONFIRMED,
  }));
  assert.ok(iosPaymentReturnNotice({
    platform: "ios",
    messageType: MessageType.DIGITAL_METAL_PURCHASE_CREDITED,
  }));
});

test("the iOS return notice is a tappable alert, not a silent background push", () => {
  const message = buildFcmV1Message({
    registrationToken: "token",
    title: "Payment successful",
    body: "Tap to go back to the app.",
    data: { deepLink: "/payments/pay_1", returnToApp: "1" },
    messageType: MessageType.PAYMENT_SUCCESS,
    iosReturnToApp: true,
  });
  assert.equal(message.notification.title, "Payment successful");
  assert.equal(message.apns.headers["apns-push-type"], "alert");
  assert.equal(message.apns.headers["apns-priority"], "10");
  assert.equal(message.apns.payload.aps.sound, "default");
  assert.equal(message.apns.payload.aps["interruption-level"], "time-sensitive");
  assert.equal(message.apns.payload.aps["content-available"], undefined);
  assert.equal(message.data.deepLink, "/payments/pay_1");
  assert.equal(message.data.returnToApp, "1");
});

test("scheme payment pushes carry the payment mode used to choose the iOS banner", () => {
  const payload = buildPushPayload({
    message: { _id: "msg_1", type: MessageType.PAYMENT_SUCCESS, templateParams: {} },
    payment: { _id: "pay_1", amountPaise: 100000, mode: PaymentMode.ONLINE_GATEWAY },
    scheme: { _id: "sch_1", enrollmentNumber: "ENR-1", planSnapshot: { displayName: "11+1" } },
    tenant: { displayName: "Nakshatra" },
  });
  assert.equal(payload.data.paymentMode, PaymentMode.ONLINE_GATEWAY);
  assert.equal(payload.data.deepLink, "/payments/pay_1");
  assert.equal(payload.title, "Payment received");
});
