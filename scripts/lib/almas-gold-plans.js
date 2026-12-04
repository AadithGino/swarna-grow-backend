import { PaymentPattern, SchemePlanStatus } from "../../src/constants/enums.js";

export const ALMAS_AVAILABILITY = {
  allBranches: true,
  branchIds: [],
  visibleInCustomerApp: true,
  customerSelfEnrolAllowed: true,
};

const CASH_TERMS = `Almas Gold — Flexi Cash Savings Scheme

· Choose your monthly savings amount when you enrol.
· Pay that amount once each month for 11 consecutive months.
· Redeem your accumulated savings toward gold jewellery in the 12th month.
· Gold is priced at the prevailing rate on the date of purchase; GST applies as per law.
· Scheme value is applied toward your jewellery bill — no cash payout.
· Visit any Almas Gold showroom with your passbook and valid ID to redeem.
· Branch locations: Puthiyatheru · Kunipalli · Valiyannur`;

export function buildAlmasCashPlan() {
  return {
    name: "Almas Gold Flexi Savings 11",
    code: "ALMAS11CASH",
    displayName: "Cash savings · you choose the amount",
    description:
      "Pick any monthly amount, pay for 11 months, and use your savings toward gold jewellery in month 12.",
    valueBasis: "CASH",
    paymentPattern: PaymentPattern.FIXED,
    durationMonths: 12,
    installmentCount: 11,
    amountRules: {
      amountMode: "CUSTOMER_CHOSEN",
      minInstallmentPaise: 50_000,
      maxInstallmentPaise: 5_000_000,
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
      maxPaymentPerTransactionPaise: 5_000_000,
    },
    schemePurchaseRules: {
      channel: "BOTH",
      settlementBases: ["CASH_VALUE"],
      makingChargeWaiver: { kind: "PERCENT", basisPoints: 1800 },
    },
    benefit: {
      type: "TEXT_ONLY",
      textBenefit: "Up to 18% wastage benefit on eligible gold jewellery at redemption.",
      displayLabel: "Wastage benefit up to 18%",
      eligibility: {
        requireAllInstallmentsPaid: true,
        maxAllowedDefaults: 0,
        minMonthsCompleted: 11,
      },
    },
    redemptionRules: {
      prematureClosureAllowed: true,
      lockInMonths: 0,
      prematurePenalty: { mode: "PERCENT_OF_PAID", value: 0, benefitTreatment: "FORFEIT" },
      allowedModes: ["PURCHASE_ADJUSTMENT"],
      redeemAtAnyBranch: true,
    },
    availability: ALMAS_AVAILABILITY,
    termsText: CASH_TERMS,
    status: SchemePlanStatus.ACTIVE,
  };
}