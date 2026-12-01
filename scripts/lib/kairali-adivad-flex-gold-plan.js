import { PaymentPattern, SchemePlanStatus } from "../../src/constants/enums.js";

export const KAIRALI_ADIVAD_GOLD_RULES = {
  rateSource: "TENANT_DAILY_RATE",
  weightRoundingMode: "HALF_UP",
  weightPrecisionMg: 1,
  blockPaymentIfRateNotSet: true,
};

export const KAIRALI_ADIVAD_AVAILABILITY = {
  allBranches: true,
  branchIds: [],
  visibleInCustomerApp: true,
  customerSelfEnrolAllowed: true,
};

const TERMS = `Kairali — Flexible Gold Weight Savings

· Gold weight scheme: every payment buys 22K gold at the day’s rate.
· For the full plan period you may pay any amount you choose, at any time (no fixed monthly instalment).
· Multiple payments per month are allowed.
· Redeem from maturity when the plan period is complete (as per store policy).
· Benefit: zero making charges on your scheme gold when you purchase eligible jewellery.
· KYC is not required to enrol; bring ID when you visit for redemption.
· Premature closure may forfeit the making-charge benefit.`;

/**
 * @param {{ durationMonths?: number; code?: string; nameSuffix?: string }} [opts]
 */
export function buildKairaliAdivadFlexGoldPlan(opts = {}) {
  const flexMonths = opts.durationMonths ?? 12;
  const code = opts.code ?? `KADGOLD${flexMonths}`;
  /** flexMonths of free contributions + 1 closure month (contract requires cappedPhaseCycles ≥ 1). */
  const durationMonths = flexMonths + 1;
  const installmentCount = durationMonths;
  return {
    name: `Kairali Flexi Gold ${flexMonths} months`,
    code,
    displayName: `Flexi gold · ${flexMonths} months`,
    description:
      `Pay any amount at any time for ${flexMonths} months; each payment adds 22K gold weight. Complete the closure month to mature; redeem with no making charges on scheme gold.`,
    valueBasis: "GOLD_WEIGHT",
    paymentPattern: PaymentPattern.FLEXIBLE,
    durationMonths,
    installmentCount,
    amountRules: {
      amountMode: "CUSTOMER_CHOSEN",
      minInstallmentPaise: 10_000,
      maxInstallmentPaise: 10_000_000,
      multipleOfPaise: 100,
    },
    scheduleRules: {
      dueDateRule: "JOIN_ANNIVERSARY",
      graceDays: 0,
      /** Enrolment month is cycle 1 — required for “pay any time” flex (app must not use START_NEXT_CYCLE). */
      firstInstallmentModeDefault: "COLLECT_NOW",
      firstInstallmentModeEditable: false,
    },
    paymentRules: {
      partialPaymentAllowed: true,
      advancePaymentAllowed: false,
      maxAdvanceInstallments: 0,
      minPaymentPaise: 10_000,
    },
    flexibleRules: {
      phaseMode: "FLEXIBLE_THEN_CAPPED",
      capMode: "FLEXIBLE_PHASE_AVERAGE",
      carryForwardMode: "NONE",
      flexiblePhaseCycles: flexMonths,
      cappedPhaseCycles: 1,
      averagingDivisor: flexMonths,
      frequencyMode: "MULTIPLE",
      flexiblePhase: {
        minimumPaymentPaise: 10_000,
        maximumPaymentPaise: 10_000_000,
        paymentIncrementPaise: 100,
        minTotalPaise: 10_000,
        maxPaymentsPerCycle: null,
        paymentsRequiredPerCycle: 0,
      },
      capComputation: {
        formula: "FLEXIBLE_PHASE_TOTAL_DIV_AVERAGING_DIVISOR",
        roundingMode: "ROUND_UP",
        roundToNearestPaise: 100,
        minCycleCapPaise: 10_000,
        maxCycleCapPaise: 10_000_000,
        onZeroFlexiblePhaseTotal: "CLOSE_SCHEME",
        onBelowMinimumTotal: "USE_MINIMUM",
      },
      cappedPhase: {
        minimumPaymentPaise: 10_000,
        paymentIncrementPaise: 100,
        allowFinalRemainderBelowMinimum: true,
        allowFutureCyclePayment: false,
        maxAdvanceCycles: 0,
      },
    },
    goldRules: KAIRALI_ADIVAD_GOLD_RULES,
    schemePurchaseRules: {
      channel: "BOTH",
      settlementBases: ["GOLD_WEIGHT", "CASH_VALUE"],
      makingChargeWaiver: { kind: "FULL" },
    },
    benefit: {
      type: "TEXT_ONLY",
      displayLabel: "Zero making charges on jewellery purchase",
      eligibility: {
        requireAllInstallmentsPaid: false,
        maxAllowedDefaults: flexMonths,
        minMonthsCompleted: flexMonths,
      },
    },
    redemptionRules: {
      prematureClosureAllowed: true,
      lockInMonths: 3,
      prematurePenalty: { mode: "PERCENT_OF_PAID", value: 0, benefitTreatment: "FORFEIT" },
      allowedModes: ["PURCHASE_ADJUSTMENT", "GOLD_HANDOVER", "CASH"],
      redeemAtAnyBranch: true,
    },
    availability: KAIRALI_ADIVAD_AVAILABILITY,
    termsText: TERMS,
    status: SchemePlanStatus.ACTIVE,
  };
}

/** Self-enrol catalog: 12-month and 11-month flexible contribution periods (+1 closure month each). */
export const KAIRALI_ADIVAD_PLAN_DURATIONS = [12, 11];