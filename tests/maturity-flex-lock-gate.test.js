import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildFlexibleSchemeCycleRows } from "../src/lib/calendar-cycle.js";
import { assessMaturityContributionEligibility } from "../src/lib/maturity-eligibility.js";
import { FlexiblePhase } from "../src/constants/enums.js";

const flexRules6_5 = {
  flexiblePhaseCycles: 6,
  cappedPhaseCycles: 5,
  averagingDivisor: 6,
  flexiblePhase: { minimumPaymentPaise: 10_000, maximumPaymentPaise: 2_500_000 },
  capComputation: { formula: "FLEXIBLE_PHASE_TOTAL_DIV_AVERAGING_DIVISOR", minCycleCapPaise: 50_000 },
  cappedPhase: { minimumPaymentPaise: 10_000, paymentIncrementPaise: 1_000 },
};

describe("flex maturity requires capped phase lock", () => {
  it("blocks when free phase ended but flexible lock was never applied", () => {
    const startDate = "2026-01-10";
    const cycles = buildFlexibleSchemeCycleRows({
      startDate,
      durationMonths: 12,
      firstInstallmentMode: "COLLECT_NOW",
    });
    for (let i = 0; i < 6; i += 1) {
      cycles[i].paidPaise = 100_000;
    }
    const scheme = {
      paymentPattern: "FLEXIBLE",
      flexiblePhase: FlexiblePhase.FLEXIBLE,
      planSnapshot: {
        paymentPattern: "FLEXIBLE",
        durationMonths: 12,
        installmentCount: 11,
        flexibleRules: flexRules6_5,
      },
      cycles,
      startDate,
    };
    const result = assessMaturityContributionEligibility(scheme);
    assert.equal(result.paymentEligible, false);
    assert.equal(result.reason, "FLEXIBLE_LOCK_NOT_APPLIED");
  });

  it("blocks capped phase with zero caps on all capped months (lock skipped)", () => {
    const startDate = "2020-01-10";
    const cycles = buildFlexibleSchemeCycleRows({
      startDate,
      durationMonths: 12,
      firstInstallmentMode: "COLLECT_NOW",
    });
    for (let i = 0; i < 6; i += 1) {
      cycles[i].paidPaise = 100_000;
    }
    const scheme = {
      paymentPattern: "FLEXIBLE",
      flexiblePhase: FlexiblePhase.CAPPED,
      planSnapshot: {
        paymentPattern: "FLEXIBLE",
        durationMonths: 12,
        installmentCount: 11,
        flexibleRules: flexRules6_5,
      },
      cycles,
      startDate,
    };
    const result = assessMaturityContributionEligibility(scheme);
    assert.equal(result.paymentEligible, false);
    assert.equal(result.reason, "FLEXIBLE_LOCK_NOT_APPLIED");
  });

  it("allows when capped cycles have caps and net contribution", () => {
    const startDate = "2020-01-10";
    const cycles = buildFlexibleSchemeCycleRows({
      startDate,
      durationMonths: 12,
      firstInstallmentMode: "COLLECT_NOW",
    });
    for (let i = 6; i < 11; i += 1) {
      cycles[i].capPaise = 100_000;
      cycles[i].paidPaise = 100_000;
    }
    const scheme = {
      paymentPattern: "FLEXIBLE",
      flexiblePhase: FlexiblePhase.CAPPED,
      planSnapshot: {
        paymentPattern: "FLEXIBLE",
        durationMonths: 12,
        installmentCount: 11,
        flexibleRules: flexRules6_5,
      },
      cycles,
      startDate,
    };
    assert.equal(assessMaturityContributionEligibility(scheme).paymentEligible, true);
  });
});