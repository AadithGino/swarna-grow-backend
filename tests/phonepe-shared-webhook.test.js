import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  callbackTypeForPhonePeEvent,
  normalizePhonePeCallbackBody,
  phonePeAuthorizationDigest,
  phonePeAuthorizationMatches,
  phonePeCallbackLookupIds,
} from "../src/lib/phonepe-shared-webhook.js";

test("shared webhook digest is sha256 of username:password", () => {
  const digest = phonePeAuthorizationDigest("swarnagrowhook1", "SwarnaHook2026");
  assert.equal(digest, createHash("sha256").update("swarnagrowhook1:SwarnaHook2026").digest("hex"));
  assert.equal(digest.length, 64);
  assert.equal(phonePeAuthorizationMatches(digest, "swarnagrowhook1", "SwarnaHook2026"), true);
  assert.equal(phonePeAuthorizationMatches(`SHA256 ${digest.toUpperCase()}`, "swarnagrowhook1", "SwarnaHook2026"), true);
  assert.equal(phonePeAuthorizationMatches(digest, "swarnagrowhook1", "other"), false);
});

test("dashboard event names become the callback types the worker settles", () => {
  assert.equal(callbackTypeForPhonePeEvent("checkout.order.completed"), "CHECKOUT_ORDER_COMPLETED");
  assert.equal(callbackTypeForPhonePeEvent("checkout.order.failed"), "CHECKOUT_ORDER_FAILED");
  assert.equal(callbackTypeForPhonePeEvent("pg.refund.completed"), "PG_REFUND_COMPLETED");
  assert.equal(callbackTypeForPhonePeEvent("pg.refund.failed"), "PG_REFUND_FAILED");
  const normalized = normalizePhonePeCallbackBody({
    event: "checkout.order.completed",
    payload: { merchantOrderId: "pmi_1", amount: 10000 },
  });
  assert.deepEqual(normalized, {
    type: "CHECKOUT_ORDER_COMPLETED",
    payload: { merchantOrderId: "pmi_1", amount: 10000 },
  });
});

test("lookup ids include the merchant order and the refund's original order", () => {
  assert.deepEqual(
    phonePeCallbackLookupIds({
      merchantOrderId: "pmi_1",
      originalMerchantOrderId: "plk_2",
      orderId: "OMO1",
    }),
    ["pmi_1", "plk_2", "OMO1"],
  );
});
