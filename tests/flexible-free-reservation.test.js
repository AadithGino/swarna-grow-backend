import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  flexibleOnlineReservationBlocksManualPayment,
  quoteAfterPendingIntentReservation,
} from "../src/services/payment.service.js";

describe("flexible free window payment reservation", () => {
  it("does not subtract pending intent sums from per-payment max", () => {
    const quote = {
      model: "FLEXIBLE",
      phase: "FLEXIBLE",
      maxPayablePaise: 2_500_000,
      payable: true,
    };
    const adjusted = quoteAfterPendingIntentReservation(quote, 2_500_000);
    assert.equal(adjusted.maxPayablePaise, 2_500_000);
    assert.equal(adjusted.reservedPaise, 2_500_000);
  });

  it("subtracts pending amounts for capped phase", () => {
    const quote = {
      model: "FLEXIBLE",
      phase: "CAPPED",
      maxPayablePaise: 500_000,
      remainingPaise: 500_000,
      payable: true,
    };
    const adjusted = quoteAfterPendingIntentReservation(quote, 200_000);
    assert.equal(adjusted.maxPayablePaise, 300_000);
    assert.equal(adjusted.remainingPaise, 300_000);
  });

  it("does not block staff manual payments in free window when intents are pending", () => {
    const quote = {
      model: "FLEXIBLE",
      phase: "FLEXIBLE",
      maxPayablePaise: 2_500_000,
    };
    assert.equal(
      flexibleOnlineReservationBlocksManualPayment(quote, 2_500_000, 1_255_000),
      false,
    );
  });

  it("blocks staff manual payments in capped phase when intent reserves capacity", () => {
    const quote = {
      model: "FLEXIBLE",
      phase: "CAPPED",
      maxPayablePaise: 500_000,
      remainingPaise: 500_000,
    };
    assert.equal(
      flexibleOnlineReservationBlocksManualPayment(quote, 200_000, 400_000),
      true,
    );
    assert.equal(
      flexibleOnlineReservationBlocksManualPayment(quote, 200_000, 100_000),
      false,
    );
  });
});