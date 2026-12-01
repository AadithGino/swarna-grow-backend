/**
 * Kairali (Adivad) — flexible gold-weight (any amount, any time), zero MC benefit,
 * customer self-enrol, KYC off. Copies PhonePe (sandbox) + Message Central from KAIRALI.
 *
 *   npm run seed:kairali-adivad
 *
 * Admin: tenant KAIRALIADIVAD · mobile 9847033601 · password 2026
 * Customer: /customer/kairaliadivad/login
 *
 * Flex plans use COLLECT_NOW (locked) so self-enrol can pay in month 1 without waiting for the next calendar cycle.
 * After changing plan rules in lib/kairali-adivad-flex-gold-plan.js, run: npm run patch:kairali-adivad-flex-gold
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
import { today } from "../src/lib/date.js";
import { Branch, GoldRate, SchemePlan, SubscriptionPlan, Tenant, User } from "../src/models/index.js";
import { copyTenantIntegrationSecrets } from "./lib/copy-tenant-integration-secrets.js";
import {
  buildKairaliAdivadFlexGoldPlan,
  KAIRALI_ADIVAD_PLAN_DURATIONS,
} from "./lib/kairali-adivad-flex-gold-plan.js";

const DEMO = {
  tenantCode: "KAIRALIADIVAD",
  tenantName: "Kairali Jewellers",
  displayName: "Kairali",
  city: "Kochi",
  ownerName: "Kairali Adivad Admin",
  ownerMobile: process.env.KAIRALIADIVAD_OWNER_MOBILE?.trim() || "9847033601",
  ownerPassword: process.env.KAIRALIADIVAD_OWNER_PASSWORD?.trim() || "2026",
  goldRatePerGramPaise: Number(process.env.KAIRALIADIVAD_GOLD_RATE_PAISE ?? 725_000),
};

const TERMS = buildKairaliAdivadFlexGoldPlan().termsText;

async function wipeTenant(code) {
  const existing = await Tenant.findOne({ code }).lean();
  if (!existing) return;
  const tenantId = existing._id;
  const {
    LedgerEntry,
    Payment,
    PaymentIntent,
    PaymentLink,
    Scheme,
    Customer,
    SchemePlan,
    GoldRate,
    Redemption,
    Counter,
  } = await import("../src/models/index.js");
  await LedgerEntry.collection.deleteMany({ tenantId });
  for (const Model of [
    Payment,
    PaymentIntent,
    PaymentLink,
    Scheme,
    Redemption,
    Customer,
    SchemePlan,
    GoldRate,
  ]) {
    await Model.deleteMany({ tenantId });
  }
  await User.deleteMany({ tenantId, type: UserType.TENANT_USER });
  await Branch.deleteMany({ tenantId });
  await Counter.deleteMany({ _id: { $regex: `^${tenantId}:` } });
  await Tenant.deleteOne({ _id: tenantId });
}

async function main() {
  await connectDatabase();
  await wipeTenant(DEMO.tenantCode);

  const growthPlan =
    (await SubscriptionPlan.findOne({ tier: PlanTier.GROWTH, active: true }).lean()) ??
    (await SubscriptionPlan.findById("splan_growth").lean());
  const planFeaturesSnapshot = {
    ...DEFAULT_PLAN_FEATURES[PlanTier.GROWTH],
    customerSelfEnrol: true,
    flexibleScheme: true,
    goldWeightScheme: true,
    ecommerce: false,
    ecommercePayments: false,
    onlinePayments: true,
  };

  const tenantId = createId("tenant");
  const branchId = createId("branch");
  const ownerId = createId("user");
  const passwordHash = await argon2.hash(DEMO.ownerPassword, {
    type: argon2.argon2id,
    memoryCost: 19_456,
    timeCost: 2,
    parallelism: 1,
  });

  const ownerMobile10 = DEMO.ownerMobile.replace(/\D/g, "").slice(-10);
  const mobileE164 = `+91${ownerMobile10}`;

  await Tenant.create({
    _id: tenantId,
    code: DEMO.tenantCode,
    name: DEMO.tenantName,
    displayName: DEMO.displayName,
    mobile: mobileE164,
    supportNumber: ownerMobile10,
    email: "store@kairali-adivad.example",
    status: TenantStatus.ACTIVE,
    goLiveAt: new Date(),
    address: {
      line1: "Kairali Showroom",
      city: DEMO.city,
      state: "Kerala",
      pincode: "682001",
    },
    branding: {
      displayName: DEMO.displayName,
      primaryColor: "#0D4F4C",
      accentColor: "#C9A227",
    },
    settings: {
      requireKycForEnrolment: false,
      oneActiveSchemePerCustomer: false,
      customerAppMaintenance: false,
    },
    operations: {
      multiSchemePerCustomer: true,
      receiptPrefix: "KAD",
      customerSelfEnrolEnabled: true,
      customerSelfRegistrationEnabled: true,
      customerAppWriteEnabled: true,
      customerAppPaymentsEnabled: true,
      ecommerceEnabled: false,
      ecommercePaymentsRolloutEnabled: false,
      digitalMetalsEnabled: false,
      termsAndConditions: TERMS,
    },
    featureFlags: {
      customerAppEnabled: true,
      customerSelfEnrol: true,
      staffAppEnabled: true,
      onlinePayments: true,
      flexibleScheme: true,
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
        schemePlans: 15,
        whatsappMessages: 2000,
      },
      planFeaturesSnapshot,
      featureOverrides: {},
    },
  });

  const branch = await Branch.create({
    _id: branchId,
    tenantId,
    code: "MAIN",
    name: "Kairali Main",
    address: { line1: "Showroom", city: DEMO.city, state: "Kerala", pincode: "682001" },
    isHeadOffice: true,
    active: true,
  });

  await User.create({
    _id: ownerId,
    type: UserType.TENANT_USER,
    tenantId,
    branchId: null,
    role: TenantRole.TENANT_OWNER,
    name: DEMO.ownerName,
    mobile: ownerMobile10,
    passwordHash,
    mustSetPassword: false,
    status: UserStatus.ACTIVE,
    permissions: ROLE_PERMISSIONS[TenantRole.TENANT_OWNER],
  });

  await GoldRate.create({
    _id: createId("goldRate"),
    tenantId,
    branchId: null,
    ratePerGramPaise: DEMO.goldRatePerGramPaise,
    effectiveDate: today(),
    purity: "22K",
    source: "MANUAL",
    enteredBy: ownerId,
  });

  const plans = [];
  for (const durationMonths of KAIRALI_ADIVAD_PLAN_DURATIONS) {
    const body = validateCompletePlan(buildKairaliAdivadFlexGoldPlan({ durationMonths }));
    plans.push(
      await SchemePlan.create({
        _id: createId("plan"),
        tenantId,
        ...body,
        createdBy: ownerId,
        version: 1,
      }),
    );
  }

  const { phonepe, messageCentral } = await copyTenantIntegrationSecrets({
    sourceCode: "KAIRALI",
    targetCode: DEMO.tenantCode,
    preserveTargetEcommerce: true,
  });

  console.log("\n=== Kairali Adivad tenant ready ===\n");
  console.log(`Tenant code:     ${DEMO.tenantCode}`);
  console.log(`Display name:    ${DEMO.displayName}`);
  console.log(`Admin login:     ${ownerMobile10} / ${DEMO.ownerPassword}`);
  console.log(`Branch:          ${branch.name}`);
  console.log(`Customer portal: /customer/${DEMO.tenantCode.toLowerCase()}/login`);
  console.log(`PhonePe:         ${phonepe.environment ?? "—"} (from KAIRALI)`);
  console.log(
    `Message Central: ${messageCentral?.customerId ? `customer ${messageCentral.customerId}` : "—"}`,
  );
  console.log(`Plans (${plans.length}):`);
  for (const p of plans) {
    console.log(`  · ${p.code} — ${p.displayName} — benefit: zero MC (scheme purchase waiver FULL)`);
  }
  console.log();

  await disconnectDatabase();
}

main().catch(async (err) => {
  console.error(err);
  await disconnectDatabase().catch(() => {});
  process.exit(1);
});