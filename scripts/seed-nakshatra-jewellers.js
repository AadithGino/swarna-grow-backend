/**
 * Nakshatra Jewellers — one fixed cash scheme. Shop and digital metals stay off.
 * PhonePe and Message Central are copied from EVOLUXE, including the live environment.
 *
 * Usage: npm run seed:nakshatra-jewellers
 * Login: tenant NAKSHATRA · mobile printed at the end · password 2026
 * Customer: /customer/nakshatra/login
 */
import argon2 from "argon2";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import {
  BillingCycle,
  PlanTier,
  SchemePlanStatus,
  TenantRole,
  TenantStatus,
  UserStatus,
  UserType,
} from "../src/constants/enums.js";
import { DEFAULT_PLAN_FEATURES } from "../src/constants/plan-features.js";
import { ROLE_PERMISSIONS } from "../src/constants/permissions.js";
import { createId } from "../src/lib/ids.js";
import { validateCompletePlan } from "../src/lib/plan-merge.js";
import { invalidatePhonePeClientCache } from "../src/integrations/phonepe.provider.js";
import { invalidateMessageCentralAuthCache } from "../src/lib/message-central-credentials.js";
import { Branch, SchemePlan, SubscriptionPlan, Tenant, User } from "../src/models/index.js";

const CODE = "NAKSHATRA";
const NAME = "Nakshatra Jewellers";
const DISPLAY = "Nakshatra";
const OWNER_PASSWORD = process.env.NAKSHATRA_OWNER_PASSWORD?.trim() || "2026";
const SOURCE_CODE = "EVOLUXE";

const PLAN_TERMS = [
  "1. One fixed installment of ₹1,000 is due each month on the enrolment anniversary.",
  "2. The 12th installment is credited as a benefit when all 11 installments are paid.",
  "3. Late or missed payments may affect benefit eligibility.",
  "4. Redemption is at maturity or as per the premature closure rules shown at enrolment.",
].join("\n");

function fixedSavingPlan() {
  return {
    name: "11 Month Saving",
    code: "NAK11",
    displayName: "11+1 Saving Scheme",
    description: "Pay ₹1,000 for 11 months. The 12th month is the maturity benefit.",
    valueBasis: "CASH",
    paymentPattern: "FIXED",
    durationMonths: 12,
    installmentCount: 12,
    amountRules: {
      amountMode: "JEWELLER_FIXED",
      fixedAmountPaise: 100_000,
      minInstallmentPaise: 100_000,
      maxInstallmentPaise: 100_000,
    },
    scheduleRules: {
      dueDateRule: "JOIN_ANNIVERSARY",
      graceDays: 5,
      firstInstallmentModeDefault: "START_NEXT_CYCLE",
      firstInstallmentModeEditable: true,
    },
    paymentRules: {
      partialPaymentAllowed: false,
      advancePaymentAllowed: false,
      maxAdvanceInstallments: 0,
      minPaymentPaise: 100_000,
      maxPaymentPerTransactionPaise: 100_000,
    },
    benefit: {
      type: "ONE_FREE_INSTALLMENT",
      displayLabel: "12th installment free",
      eligibility: { requireAllInstallmentsPaid: true, maxAllowedDefaults: 0, minMonthsCompleted: 0 },
    },
    redemptionRules: {
      prematureClosureAllowed: true,
      lockInMonths: 3,
      prematurePenalty: { mode: "PERCENT_OF_PAID", value: 2, benefitTreatment: "FORFEIT" },
      allowedModes: ["CASH", "PURCHASE_ADJUSTMENT"],
      redeemAtAnyBranch: true,
    },
    availability: {
      allBranches: true,
      branchIds: [],
      visibleInCustomerApp: true,
      customerSelfEnrolAllowed: true,
    },
    termsText: PLAN_TERMS,
    status: SchemePlanStatus.ACTIVE,
  };
}

async function pickOwnerMobile() {
  const start = Number(process.env.NAKSHATRA_OWNER_MOBILE?.trim() || "9847099701");
  for (let i = 0; i < 40; i += 1) {
    const mobile = String(start + i);
    const taken = await Tenant.findOne({
      code: { $ne: CODE },
      $or: [{ mobile }, { mobile: `+91${mobile}` }, { supportNumber: mobile }],
    }).select("_id").lean();
    if (!taken) return mobile;
  }
  throw new Error("No free owner mobile for Nakshatra Jewellers.");
}

async function wipeTenant(code) {
  const existing = await Tenant.findOne({ code }).lean();
  if (!existing) return;
  const tenantId = existing._id;
  const { LedgerEntry, Payment, PaymentIntent, PaymentLink, Scheme, Customer, SchemePlan, Counter } =
    await import("../src/models/index.js");
  await LedgerEntry.collection.deleteMany({ tenantId });
  for (const Model of [Payment, PaymentIntent, PaymentLink, Scheme, Customer, SchemePlan]) {
    await Model.deleteMany({ tenantId });
  }
  await User.deleteMany({ tenantId, type: UserType.TENANT_USER });
  await Branch.deleteMany({ tenantId });
  await Counter.deleteMany({ _id: { $regex: `^${tenantId}:` } });
  await Tenant.deleteOne({ _id: tenantId });
}

async function copyEvoluxeIntegrations(targetId) {
  const source = await Tenant.findOne({ code: SOURCE_CODE }).select("+integrationSecrets");
  if (!source?.integrationSecrets?.phonepe?.clientId) {
    throw new Error(`${SOURCE_CODE} has no PhonePe credentials.`);
  }
  if (!source.integrationSecrets?.messageCentral?.customerId) {
    throw new Error(`${SOURCE_CODE} has no Message Central credentials.`);
  }
  const phonepe = JSON.parse(JSON.stringify(source.integrationSecrets.phonepe));
  phonepe.provider = phonepe.provider ?? "PHONEPE";
  const messageCentral = JSON.parse(JSON.stringify(source.integrationSecrets.messageCentral));
  const target = await Tenant.findById(targetId).select("+integrationSecrets");
  target.integrationSecrets = {
    ...(target.integrationSecrets?.toObject?.() ?? target.integrationSecrets ?? {}),
    phonepe,
    messageCentral,
  };
  target.markModified("integrationSecrets");
  await target.save();
  invalidatePhonePeClientCache(targetId);
  invalidateMessageCentralAuthCache(targetId);
  return {
    phonepeEnvironment: phonepe.environment ?? null,
    otpVerified: messageCentral.verificationStatus ?? null,
  };
}

async function main() {
  await connectDatabase();
  await wipeTenant(CODE);

  const growthPlan =
    (await SubscriptionPlan.findOne({ tier: PlanTier.GROWTH, active: true }).lean())
    ?? (await SubscriptionPlan.findById("splan_growth").lean());
  const planFeaturesSnapshot = {
    ...DEFAULT_PLAN_FEATURES[PlanTier.GROWTH],
    ecommerce: false,
    ecommercePayments: false,
    digitalMetals: false,
    customerSelfEnrol: true,
    flexibleScheme: false,
    goldWeightScheme: false,
    onlinePayments: true,
  };

  const ownerMobile = await pickOwnerMobile();
  const passwordHash = await argon2.hash(OWNER_PASSWORD, {
    type: argon2.argon2id,
    memoryCost: 19_456,
    timeCost: 2,
    parallelism: 1,
  });
  const tenantId = createId("tenant");
  const branchId = createId("branch");
  const ownerId = createId("user");

  await Tenant.create({
    _id: tenantId,
    code: CODE,
    name: NAME,
    displayName: DISPLAY,
    mobile: `+91${ownerMobile}`,
    supportNumber: ownerMobile,
    email: "store@nakshatra-jewellers.example",
    status: TenantStatus.ACTIVE,
    goLiveAt: new Date(),
    address: { line1: NAME, city: "Kochi", state: "Kerala", pincode: "682001" },
    branding: {
      displayName: DISPLAY,
      primaryColor: "#1B3A4B",
      accentColor: "#C9A227",
      splashBackgroundColor: "#1B3A4B",
      splashTagline: "Gold savings",
    },
    settings: {
      requireKycForEnrolment: false,
      oneActiveSchemePerCustomer: false,
      customerAppMaintenance: false,
    },
    operations: {
      multiSchemePerCustomer: false,
      receiptPrefix: "NAK",
      customerSelfEnrolEnabled: true,
      customerSelfRegistrationEnabled: true,
      customerAppWriteEnabled: true,
      customerAppPaymentsEnabled: true,
      schemesEnabled: true,
      ecommerceEnabled: false,
      ecommercePaymentsRolloutEnabled: false,
      digitalMetalsEnabled: false,
      termsAndConditions: PLAN_TERMS,
    },
    featureFlags: {
      customerAppEnabled: true,
      customerSelfEnrol: true,
      staffAppEnabled: true,
      onlinePayments: true,
      flexibleScheme: false,
      goldWeightScheme: false,
      passbookImageOnPayment: false,
    },
    subscription: {
      tier: PlanTier.GROWTH,
      status: "ACTIVE",
      planId: growthPlan?._id ?? "splan_growth",
      billingCycle: BillingCycle.MONTHLY,
      startsAt: new Date(),
      renewsAt: new Date(Date.now() + 365 * 86_400_000),
      limits: {
        ...(growthPlan?.limits ?? {}),
        activeCustomers: 500,
        branches: 3,
        staff: 10,
        schemePlans: 8,
        whatsappMessages: 2000,
      },
      planFeaturesSnapshot,
      featureOverrides: { ecommerce: false, ecommercePayments: false, digitalMetals: false },
    },
  });

  await Branch.create({
    _id: branchId,
    tenantId,
    code: "MAIN",
    name: "Nakshatra Main",
    address: { line1: "Showroom", city: "Kochi", state: "Kerala", pincode: "682001" },
    isHeadOffice: true,
    active: true,
  });

  await User.create({
    _id: ownerId,
    type: UserType.TENANT_USER,
    tenantId,
    branchId: null,
    role: TenantRole.TENANT_OWNER,
    name: "Nakshatra Admin",
    mobile: ownerMobile,
    passwordHash,
    mustSetPassword: false,
    status: UserStatus.ACTIVE,
    permissions: ROLE_PERMISSIONS[TenantRole.TENANT_OWNER],
  });

  const planBody = validateCompletePlan(fixedSavingPlan());
  const plan = await SchemePlan.create({
    _id: createId("plan"),
    tenantId,
    ...planBody,
    createdBy: ownerId,
    version: 1,
  });

  const copied = await copyEvoluxeIntegrations(tenantId);

  console.log("\n=== Nakshatra Jewellers ready ===\n");
  console.log(`Tenant code:  ${CODE}`);
  console.log(`Portal login: ${ownerMobile} / ${OWNER_PASSWORD}`);
  console.log(`Customer app: /customer/${CODE.toLowerCase()}/login`);
  console.log(`Plan:         ${plan.code} — ${plan.displayName} — ₹1,000 fixed`);
  console.log(`PhonePe:      ${copied.phonepeEnvironment} (from ${SOURCE_CODE})`);
  console.log(`OTP:          Message Central from ${SOURCE_CODE} (${copied.otpVerified ?? "copied"})`);
  console.log(`Webhook:      https://api.swarnagrow.com/api/v1/webhooks/phonepe/${tenantId}`);
  console.log("Shop:         off\n");

  await disconnectDatabase();
}

main().catch(async (err) => {
  console.error(err);
  await disconnectDatabase().catch(() => {});
  process.exit(1);
});
