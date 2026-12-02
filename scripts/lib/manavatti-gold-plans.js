import { PaymentPattern, SchemePlanStatus } from "../../src/constants/enums.js";

export const MANAVATTI_AVAILABILITY = {
  allBranches: true,
  branchIds: [],
  visibleInCustomerApp: true,
  customerSelfEnrolAllowed: true,
};

export const MANAVATTI_GOLD_RULES = {
  rateSource: "TENANT_DAILY_RATE",
  weightRoundingMode: "HALF_UP",
  weightPrecisionMg: 1,
  blockPaymentIfRateNotSet: true,
};

const CASH_TERMS = `Manavatti — Cash-Based Scheme

· Pay once each month for 12 months.
· Choose any amount between ₹500 and ₹5,000 for that month’s payment.
· You may split the month’s amount across smaller payments if the plan allows partial payments within the cycle.
· At the end of the 12th month, use your savings toward gold jewellery with making charges (MC) completely waived on eligible purchases.
· Redemption and benefit rules apply as published by Manavatti Gold & Diamonds.`;

const WEIGHT_TERMS = `Manavatti — Weight-Based Scheme

· Gold weight is locked using the prevailing gold rate on the day of each payment.
· Pay any amount, any number of times, on any day during the plan period.
· Each payment adds gold weight at that day’s rate.
· At maturity, receive a 65% discount on making charges when you purchase eligible jewellery with your scheme gold.
· Redemption and benefit rules apply as published by Manavatti Gold & Diamonds.`;

export function buildManavattiCashPlan() {
  return {
    name: "Manavatti Cash Savings 12",
    code: "MVTCASH12",
    displayName: "Cash-based · ₹500–₹5,000 / month",
    description:
      "Pay once a month for 12 months. Choose any amount from ₹500 to ₹5,000 each month. At maturity, gold jewellery comes with making charges fully waived.",
    valueBasis: "CASH",
    paymentPattern: PaymentPattern.FIXED,
    durationMonths: 12,
    installmentCount: 12,
    amountRules: {
      amountMode: "CUSTOMER_CHOSEN",
      minInstallmentPaise: 50_000,
      maxInstallmentPaise: 500_000,
      multipleOfPaise: 100,
    },
    scheduleRules: {
      dueDateRule: "JOIN_ANNIVERSARY",
      graceDays: 5,
      firstInstallmentModeDefault: "START_NEXT_CYCLE",
      firstInstallmentModeEditable: true,
    },
    paymentRules: {
      partialPaymentAllowed: true,
      advancePaymentAllowed: false,
      maxAdvanceInstallments: 0,
      minPaymentPaise: 10_000,
      maxPaymentPerTransactionPaise: 500_000,
    },
    schemePurchaseRules: {
      channel: "BOTH",
      settlementBases: ["CASH_VALUE"],
      makingChargeWaiver: { kind: "FULL" },
    },
    benefit: {
      type: "TEXT_ONLY",
      textBenefit: "Making charges fully waived on eligible jewellery at the end of month 12.",
      displayLabel: "100% making charges waived at maturity",
      eligibility: {
        requireAllInstallmentsPaid: true,
        maxAllowedDefaults: 0,
        minMonthsCompleted: 12,
      },
    },
    redemptionRules: {
      prematureClosureAllowed: true,
      lockInMonths: 0,
      prematurePenalty: { mode: "PERCENT_OF_PAID", value: 0, benefitTreatment: "FORFEIT" },
      allowedModes: ["PURCHASE_ADJUSTMENT"],
      redeemAtAnyBranch: true,
    },
    availability: MANAVATTI_AVAILABILITY,
    termsText: CASH_TERMS,
    status: SchemePlanStatus.ACTIVE,
  };
}

export function buildManavattiWeightPlan() {
  const flexMonths = 12;
  const durationMonths = flexMonths + 1;
  return {
    name: "Manavatti Gold Weight 12",
    code: "MVTWEIGHT12",
    displayName: "Weight-based · rate locked each payment",
    description:
      "Pay any amount at any time for 12 months. Each payment locks gold at that day’s rate. At maturity, 65% off making charges on eligible jewellery.",
    valueBasis: "GOLD_WEIGHT",
    paymentPattern: PaymentPattern.FLEXIBLE,
    durationMonths,
    installmentCount: durationMonths,
    amountRules: {
      amountMode: "CUSTOMER_CHOSEN",
      minInstallmentPaise: 10_000,
      maxInstallmentPaise: 10_000_000,
      multipleOfPaise: 100,
    },
    scheduleRules: {
      dueDateRule: "JOIN_ANNIVERSARY",
      graceDays: 5,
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
    goldRules: MANAVATTI_GOLD_RULES,
    schemePurchaseRules: {
      channel: "BOTH",
      settlementBases: ["GOLD_WEIGHT", "CASH_VALUE"],
      makingChargeWaiver: { kind: "PERCENT", basisPoints: 6500 },
    },
    benefit: {
      type: "TEXT_ONLY",
      textBenefit: "65% discount on making charges at maturity on eligible jewellery purchases.",
      displayLabel: "65% off making charges at maturity",
      eligibility: {
        requireAllInstallmentsPaid: false,
        maxAllowedDefaults: flexMonths,
        minMonthsCompleted: flexMonths,
      },
    },
    redemptionRules: {
      prematureClosureAllowed: true,
      lockInMonths: 0,
      prematurePenalty: { mode: "PERCENT_OF_PAID", value: 0, benefitTreatment: "FORFEIT" },
      allowedModes: ["PURCHASE_ADJUSTMENT", "GOLD_HANDOVER"],
      redeemAtAnyBranch: true,
    },
    availability: MANAVATTI_AVAILABILITY,
    termsText: WEIGHT_TERMS,
    status: SchemePlanStatus.ACTIVE,
  };
}