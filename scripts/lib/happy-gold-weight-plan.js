import { PaymentPattern, SchemePlanStatus } from "../../src/constants/enums.js";

/** 12 months of any-amount payments. The engine requires one closure month after that. */
export const HAPPY_GOLD_WEIGHT_FLEX_MONTHS = 12;

export const HAPPY_GOLD_WEIGHT_PLAN_CODE = "HGW12";

const TERMS = `Happy Gold — Gold Weight Savings

Membership and payments
· Multiple memberships are allowed.
· For 12 months, pay any amount you choose, as many times as you like (minimum ₹100 per payment, up to ₹1,00,000 per payment).
· Each payment buys 22K gold at the day’s rate. There is no monthly instalment and no bonus.
· A final closure month follows. That month’s payment is capped to your average contribution from the 12 months.

Maturity and redemption
· No extra contribution from Happy Gold — you redeem only the gold weight your payments bought.
· Gold jewellery only — not coins or bars.
· The account holder must visit in person with the digital passbook and valid ID.
· No cash redemption — scheme gold is applied toward a jewellery purchase.

Pricing
· Gold rate, making charges and GST apply to the jewellery bill. The eligible scheme gold is applied toward that bill.`;

export function buildHappyGoldWeightPlan() {
  const flexMonths = HAPPY_GOLD_WEIGHT_FLEX_MONTHS;
  const durationMonths = flexMonths + 1;
  return {
    name: "Happy Gold Weight 12",
    code: HAPPY_GOLD_WEIGHT_PLAN_CODE,
    displayName: "Gold weight · 12 months, pay anytime",
    description:
      "Pay any amount, any number of times, for 12 months. Each payment adds 22K gold at the day’s rate. No bonus — redeem only the gold weight you paid for. A closure month follows.",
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
      textBenefit: "No bonus. Redeem only the 22K gold weight bought by your payments.",
      displayLabel: "No bonus — gold weight you paid for",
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
