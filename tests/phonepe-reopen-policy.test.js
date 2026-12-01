import test from "node:test";
import assert from "node:assert/strict";
import { PhonePePersistedCheckoutChannel } from "../src/lib/phonepe-customer-web-checkout.js";
import {
  PHONEPE_HOSTED_REOPEN_MAX_MS,
  shouldReopenPhonePeCheckout,
} from "../src/services/payment.service.js";

const req = (headers = { "x-checkout-channel": "hosted" }) => ({
  auth: { type: "CUSTOMER" },
  headers,
});

const hostedPayment = (ageMs) => ({
  status: "PENDING",
  providerTransactionId: "OMO1",
  providerPayload: {
    phonePeCheckoutChannel: PhonePePersistedCheckoutChannel.HOSTED_REDIRECT,
    checkoutRedirectUrl: "https://mercury-uat.phonepe.com/transact/uat_v3?token=t",
    phonePeInitiatedAt: new Date(Date.now() - ageMs).toISOString(),
  },
});

test("customer hosted checkout is not reopened after the fresh window", () => {
  assert.equal(
    shouldReopenPhonePeCheckout(req(), hostedPayment(PHONEPE_HOSTED_REOPEN_MAX_MS + 1000)),
    false,
  );
  assert.equal(
    shouldReopenPhonePeCheckout(req(), hostedPayment(30_000)),
    true,
  );
});

test("customer web never reopens a stored SDK checkout", () => {
  const payment = {
    status: "PENDING",
    providerTransactionId: "OMO2",
    providerPayload: {
      phonePeCheckoutChannel: PhonePePersistedCheckoutChannel.SDK_ORDER,
      phonePeSdkToken: "tok",
      phonePeInitiatedAt: new Date().toISOString(),
    },
  };
  assert.equal(shouldReopenPhonePeCheckout(req(), payment), false);
});