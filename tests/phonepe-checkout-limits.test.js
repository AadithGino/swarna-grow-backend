import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { clampPayableQuoteToPhonePe, phonePeCheckoutMaxPaise } from "../src/lib/phonepe-checkout-limits.js";

describe("phonepe-checkout-limits", () => {
  const original = process.env.PHONEPE_CHECKOUT_MAX_PAISE;
  afterEach(() => {
    if (original === undefined) delete process.env.PHONEPE_CHECKOUT_MAX_PAISE;
    else process.env.PHONEPE_CHECKOUT_MAX_PAISE = original;
  });

  it("has no ceiling unless PHONEPE_CHECKOUT_MAX_PAISE is set", () => {
    delete process.env.PHONEPE_CHECKOUT_MAX_PAISE;
    assert.equal(phonePeCheckoutMaxPaise(), null);
    const quote = { model: "FIXED", maxPayablePaise: 1_000_000, allowedAmountsPaise: [1_000_000], payable: true };
    assert.deepEqual(clampPayableQuoteToPhonePe(quote), quote);
  });

  it("clamps flexible free window max payable when configured", () => {
    process.env.PHONEPE_CHECKOUT_MAX_PAISE = "500000";
    const quote = {
      model: "FLEXIBLE",
      phase: "FLEXIBLE",
      maxPayablePaise: 2_500_000,
      minPayablePaise: 10_000,
      payable: true,
    };
    const clamped = clampPayableQuoteToPhonePe(quote);
    assert.equal(clamped.maxPayablePaise, 500_000);
    assert.equal(clamped.gatewayCheckoutMaxPaise, 500_000);
  });

  it("drops fixed amounts above a configured ceiling", () => {
    process.env.PHONEPE_CHECKOUT_MAX_PAISE = "500000";
    const clamped = clampPayableQuoteToPhonePe({
      model: "FIXED",
      maxPayablePaise: 2_000_000,
      allowedAmountsPaise: [1_000_000, 2_000_000],
      payable: true,
    });
    assert.deepEqual(clamped.allowedAmountsPaise, []);
    assert.equal(clamped.payable, false);
  });
});
