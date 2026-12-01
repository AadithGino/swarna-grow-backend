import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyQuoteToAgentCollectPreview } from "../src/services/scheme.service.js";
import { PaymentPattern, SchemeStatus } from "../src/constants/enums.js";

describe("agent collect preview from payable quote", () => {
  it("reduces capped cycle max when online intent reserves capacity", () => {
    const scheme = {
      _id: "sch_1",
      enrollmentNumber: "EN-1",
      status: SchemeStatus.ACTIVE,
      paymentPattern: PaymentPattern.FLEXIBLE,
      flexiblePhase: "CAPPED",
      planSnapshot: { flexibleRules: { flexiblePhaseCycles: 1 } },
      cycles: [
        { cycle: "2025-11", capPaise: 500_000, paidPaise: 100_000 },
        { cycle: "2025-12", capPaise: 500_000, paidPaise: 0 },
      ],
      installments: [],
    };
    const quote = {
      model: "FLEXIBLE",
      phase: "CAPPED",
      targetCycle: "2025-12",
      minPayablePaise: 10_000,
      maxPayablePaise: 300_000,
      remainingPaise: 300_000,
      capPaise: 500_000,
      paidPaise: 0,
      reservedPaise: 200_000,
      payable: true,
    };
    const preview = applyQuoteToAgentCollectPreview(scheme, quote);
    assert.equal(preview.payableMaxPaise, 300_000);
    assert.equal(preview.reservedPaiseOnline, 200_000);
    assert.match(preview.progressLabel, /pending online/);
  });

  it("free window keeps per-tx max with only reserved metadata", () => {
    const scheme = {
      _id: "sch_2",
      enrollmentNumber: "EN-2",
      status: SchemeStatus.ACTIVE,
      paymentPattern: PaymentPattern.FLEXIBLE,
      flexiblePhase: "FLEXIBLE",
      planSnapshot: {
        flexibleRules: {
          flexiblePhase: {
            minimumPaymentPaise: 10_000,
            maximumPaymentPaise: 2_500_000,
          },
        },
      },
      cycles: [{ cycle: "2025-11" }],
      installments: [],
    };
    const quote = {
      model: "FLEXIBLE",
      phase: "FLEXIBLE",
      targetCycle: "2025-11",
      minPayablePaise: 10_000,
      maxPayablePaise: 2_500_000,
      reservedPaise: 2_500_000,
      payable: true,
    };
    const preview = applyQuoteToAgentCollectPreview(scheme, quote);
    assert.equal(preview.payableMaxPaise, 2_500_000);
    assert.equal(preview.reservedPaiseOnline, 2_500_000);
    assert.equal(preview.payable, true);
  });
});