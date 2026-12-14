import test from "node:test";
import assert from "node:assert/strict";
import { digitalMetalPurchaseNoticeBody } from "../src/lib/digital-metals-notification-processor.js";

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
