import { PaymentPattern, SchemePlanStatus } from "../../src/constants/enums.js";

export const GOLD_LAND_WEIGHT_PLAN_CODE = "GLWEIGHT12";

const TERMS = `Gold Land — Gold Weight Savings

Membership and payments
· Pay any amount you choose, as many times as you like, during the 12-month flexible period (minimum ₹100 per payment).
· Each payment buys 22K gold at the gold rate applicable on that payment date — your weight is locked per payment.
· There is no fixed monthly instalment. A final closure month follows the 12-month period.

Maturity and redemption
· Redeem the gold weight accumulated through your payments toward eligible jewellery.
· Gold jewellery only — not coins or bars unless published by Gold Land.
· The account holder must visit with the digital passbook and valid ID where required.
· Scheme gold is applied toward the jewellery bill; making charges and GST may apply as published.

Pricing
· Daily gold rate is set by Gold Land. Payments are blocked if today's rate is not set.`;

export function buildGoldLandWeightPlan() {
  const flexMonths = 12;
  const durationMonths = flexMonths + 1;
  return {
    name: "Gold Land Weight 12",
    code: GOLD_LAND_WEIGHT_PLAN_CODE,
    displayName: "Gold weight · unlimited payments",
    description:
      "Pay any amount, any number of times, for 12 months. Each payment adds 22K gold at that day's rate. A closure month follows.",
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
    goldRules: {
      rateSource: "TENANT_DAILY_RATE",
      weightRoundingMode: "HALF_UP",
      weightPrecisionMg: 1,
      blockPaymentIfRateNotSet: true,
    },
    benefit: {
      type: "TEXT_ONLY",
      textBenefit: "Accumulated 22K gold weight from each payment at that day's rate.",
      displayLabel: "Gold weight locked on every payment",
      eligibility: {
        requireAllInstallmentsPaid: false,
        maxAllowedDefaults: flexMonths,
        minMonthsCompleted: 0,
      },
    },
    redemptionRules: {
      prematureClosureAllowed: true,
      lockInMonths: 0,
      prematurePenalty: { mode: "PERCENT_OF_PAID", value: 0, benefitTreatment: "FORFEIT" },
      allowedModes: ["PURCHASE_ADJUSTMENT"],
      redeemAtAnyBranch: true,
    },
    availability: {
      allBranches: true,
      branchIds: [],
      visibleInCustomerApp: true,
      customerSelfEnrolAllowed: true,
    },
    termsText: TERMS,
    status: SchemePlanStatus.ACTIVE,
  };
}