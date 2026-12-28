import { PaymentPattern, SchemePlanStatus } from "../../src/constants/enums.js";

const MIN_PAYMENT_PAISE = 10_000;
const MAX_PAYMENT_PAISE = 100_000_000;
const MAX_CYCLE_CAP_PAISE = 1_000_000_000;

export const NAKSHATRA_GOLD_PURCHASE_TERMS = [
  "Nakshatra Jewellers — Gold Purchase Plan",
  "0% making charge · 0% wastage",
  "",
  "1. Eleven monthly instalments: Complete a minimum of eleven monthly instalments to enjoy this scheme.",
  "2. Unlimited flexibility: For the first six months, pay as much as you like. There are no limits — contribute as much as you want.",
  "3. Structured payments: During the remaining six months, your monthly payment will be capped at the total average of your first six months' contributions.",
  "4. Affordable instalments: Start your journey with instalments as low as ₹100 and above.",
  "5. Convenient collection: Our agents will visit your home to collect payments. Prefer digital? We accept Google Pay and PhonePe too. Pay at home and send us your payment screenshots and we will send you your receipt through WhatsApp.",
  "6. Pay anytime, anywhere: There's no fixed date or amount. Pay as it suits you, on any date that works for you.",
  "7. Design your dream: Choose from a wide array of designs — antique, Arabic, Turkish, and more. Customised orders are welcome; scheme holders can opt for any design.",
  "8. Quality assurance: We provide only 916 hallmarked HUID gold ornaments.",
  "9. Emergency withdrawals: Need funds? After six months, you can collect the total amount paid without any penalties or deductions in case of emergencies.",
].join("\n");

/** Cash plan: 6 free months from ₹100, then 5 capped months at the free-phase monthly average; matures at month 12. */
export function buildNakshatraGoldPurchasePlan() {
  return {
    name: "Gold Purchase Plan",
    code: "NAKGPP",
    displayName: "Nakshatra Gold Purchase Plan",
    description:
      "Pay any amount from ₹100 for the first six months, then up to your six-month monthly average. Minimum eleven monthly instalments. 0% making charge and 0% wastage.",
    valueBasis: "CASH",
    paymentPattern: PaymentPattern.FLEXIBLE,
    durationMonths: 12,
    installmentCount: 11,
    amountRules: {
      amountMode: "CUSTOMER_CHOSEN",
      slabsPaise: [],
      minInstallmentPaise: MIN_PAYMENT_PAISE,
      maxInstallmentPaise: MAX_PAYMENT_PAISE,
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
      minPaymentPaise: MIN_PAYMENT_PAISE,
    },
    flexibleRules: {
      phaseMode: "FLEXIBLE_THEN_CAPPED",
      capMode: "FLEXIBLE_PHASE_AVERAGE",
      carryForwardMode: "NONE",
      flexiblePhaseCycles: 6,
      cappedPhaseCycles: 5,
      averagingDivisor: 6,
      frequencyMode: "MULTIPLE",
      flexiblePhase: {
        minimumPaymentPaise: MIN_PAYMENT_PAISE,
        maximumPaymentPaise: MAX_PAYMENT_PAISE,
        paymentIncrementPaise: 100,
        minTotalPaise: 0,
        maxPaymentsPerCycle: null,
        paymentsRequiredPerCycle: 0,
      },
      capComputation: {
        formula: "FLEXIBLE_PHASE_TOTAL_DIV_AVERAGING_DIVISOR",
        roundingMode: "ROUND_UP",
        roundToNearestPaise: 100,
        minCycleCapPaise: MIN_PAYMENT_PAISE,
        maxCycleCapPaise: MAX_CYCLE_CAP_PAISE,
        onZeroFlexiblePhaseTotal: "USE_MINIMUM",
        onBelowMinimumTotal: "USE_MINIMUM",
      },
      cappedPhase: {
        minimumPaymentPaise: MIN_PAYMENT_PAISE,
        paymentIncrementPaise: 100,
        allowFinalRemainderBelowMinimum: true,
        allowFutureCyclePayment: false,
        maxAdvanceCycles: 0,
      },
    },
    schemePurchaseRules: {
      channel: "BRANCH",
      settlementBases: ["CASH_VALUE"],
      makingChargeWaiver: { kind: "FULL" },
    },
    benefit: {
      type: "TEXT_ONLY",
      displayLabel: "0% making charge · 0% wastage",
      textBenefit:
        "0% making charge and 0% wastage on 916 hallmarked HUID gold ornaments when you redeem at maturity.",
      eligibility: {
        requireAllInstallmentsPaid: true,
        maxAllowedDefaults: 0,
        minMonthsCompleted: 0,
      },
    },
    redemptionRules: {
      prematureClosureAllowed: true,
      lockInMonths: 6,
      prematurePenalty: { mode: "NONE", value: 0, benefitTreatment: "FORFEIT" },
      allowedModes: ["PURCHASE_ADJUSTMENT", "CASH"],
      redeemAtAnyBranch: true,
    },
    availability: {
      allBranches: true,
      branchIds: [],
      visibleInCustomerApp: true,
      customerSelfEnrolAllowed: true,
    },
    termsText: NAKSHATRA_GOLD_PURCHASE_TERMS,
    status: SchemePlanStatus.ACTIVE,
  };
}
