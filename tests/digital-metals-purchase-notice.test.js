import test from "node:test";
import assert from "node:assert/strict";
import {
  digitalMetalPayoutSettledNoticeBody,
  digitalMetalPurchaseNoticeBody,
  digitalMetalSellRequestNoticeBody,
} from "../src/lib/digital-metals-notification-processor.js";

test("a small gold buy shows rupees paid and grams, not micrograms", () => {
  assert.equal(
    digitalMetalPurchaseNoticeBody({
      quantityUg: 775,
      totalPayablePaise: 1000,
      metal: "GOLD",
    }),
    "Your ₹10 purchase of 0.000775 g gold is now in your wallet.",
  );
});

test("a gram-scale buy keeps whole grams and paise when the payment is not a round rupee", () => {
  assert.equal(
    digitalMetalPurchaseNoticeBody({
      quantityUg: 1_500_000,
      totalPayablePaise: 1050,
      metal: "SILVER",
    }),
    "Your ₹10.5 purchase of 1.5 g silver is now in your wallet.",
  );
});

test("sell request notice includes grams, metal, rupee amount, and 24-hour processing window", () => {
  assert.equal(
    digitalMetalSellRequestNoticeBody({
      quantityUg: 7600,
      settlementPaise: 9515,
      metal: "GOLD",
    }),
    "Your sell request for 0.0076 g of gold worth ₹95.15 has been sent and will be processed within 24 hours.",
  );
});

test("sell payout settled notice includes deposited rupee amount, grams, and metal", () => {
  assert.equal(
    digitalMetalPayoutSettledNoticeBody({
      amountPaise: 9515,
      quantityUg: 7600,
      metal: "GOLD",
    }),
    "Your sell request has been processed and ₹95.15 for 0.0076 g of gold has been deposited to your bank account.",
  );
});
