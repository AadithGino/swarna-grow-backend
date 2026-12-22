/**
 * Aswin Gold — scheme-only demo.
 * Fixed cash schemes, home banners, navy and gold branding. No shop, no digital metals.
 * PhonePe sandbox and Message Central OTP are copied from NAKSHATRA (read-only).
 *
 * Usage: npm run seed:aswin-gold
 * Login: tenant ASWIN · mobile printed at the end · password 2026
 * Customer: /customer/aswin/login
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import argon2 from "argon2";
import dayjs from "dayjs";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import {
  BillingCycle,
  CustomerStatus,
  EcommerceBannerDestination,
  EcommerceBannerPlacement,
  EcommerceBannerStatus,
  PaymentStatus,
  PlanTier,
  SchemePlanStatus,
  TenantRole,
  TenantStatus,
  UploadPurpose,
  UploadStatus,
  UserStatus,
  UserType,
} from "../src/constants/enums.js";
import { DEFAULT_PLAN_FEATURES } from "../src/constants/plan-features.js";
import { ROLE_PERMISSIONS } from "../src/constants/permissions.js";
import { createId } from "../src/lib/ids.js";
import { validateCompletePlan } from "../src/lib/plan-merge.js";
import { invalidatePhonePeClientCache } from "../src/integrations/phonepe.provider.js";
import { prefixStorageObjectKey, storageProvider } from "../src/integrations/storage.provider.js";
import { invalidateMessageCentralAuthCache } from "../src/lib/message-central-credentials.js";
import { enrol } from "../src/services/scheme.service.js";
import { recordPayment } from "../src/services/payment.service.js";
import { nextSequence } from "../src/services/sequence.service.js";
import {
  Branch,
  Customer,
  EcommerceBanner,
  LedgerEntry,
  Payment,
  Scheme,
  SchemePlan,
  SubscriptionPlan,
  Tenant,
  Upload,
  User,
} from "../src/models/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ASSET_DIR = path.join(__dirname, "assets/aswin-gold");

const CODE = "ASWIN";
const NAME = "Aswin Gold";
const DISPLAY = "Aswin Gold";
const SOURCE_CODE = "NAKSHATRA";
const OWNER_PASSWORD = "2026";
const DEMO_CUSTOMER_MOBILE = "9847099920";
const DEMO_CUSTOMER_NAME = "Aswin Demo";
const PAID_INSTALLMENTS = 5;

const PRIMARY = "#0A1E39";
const ACCENT = "#C9A35A";
const SPLASH = "#071428";

const BANNERS = [
  {
    file: "banner-scheme.jpg",
    title: "11 + 1 Gold Savings",
    subtitle: "Pay a fixed amount each month. One month on us.",
    displayOrder: 0,
  },
  {
    file: "banner-gold.jpg",
    title: "Save for the gold you love",
    subtitle: "Fixed monthly scheme. Redeem at the showroom.",
    displayOrder: 10,
  },
  {
    file: "banner-diamond.jpg",
    title: "Diamonds, the easy way",
    subtitle: "Join the Aswin Gold fixed savings scheme.",
    displayOrder: 20,
  },
];

function fixedPlan({ name, code, displayName, rupees }) {
  const paise = rupees * 100;
  return {
    name,
    code,
    displayName,
    description: `Pay ₹${rupees.toLocaleString("en-IN")} for 11 months. The 12th month is the maturity benefit.`,
    valueBasis: "CASH",
    paymentPattern: "FIXED",
    durationMonths: 12,
    installmentCount: 12,
    amountRules: {
      amountMode: "JEWELLER_FIXED",
      fixedAmountPaise: paise,
      minInstallmentPaise: paise,
      maxInstallmentPaise: paise,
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
      minPaymentPaise: paise,
      maxPaymentPerTransactionPaise: paise,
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
    termsText: [
      `1. One fixed installment of ₹${rupees.toLocaleString("en-IN")} is due each month on the enrolment anniversary.`,
      "2. The 12th installment is credited as a benefit when all 11 installments are paid.",
      "3. Late or missed payments may affect benefit eligibility.",
      "4. Redemption is at maturity, as jewellery purchase adjustment or cash, as per store policy.",
    ].join("\n"),
    status: SchemePlanStatus.ACTIVE,
  };
}

async function pickOwnerMobile() {
  const start = 9847099911;
  for (let i = 0; i < 40; i += 1) {
    const mobile = String(start + i);
    const takenTenant = await Tenant.findOne({
      code: { $ne: CODE },
      $or: [{ mobile }, { mobile: `+91${mobile}` }, { supportNumber: mobile }],
    }).select("_id").lean();
    const takenUser = await User.findOne({ mobile, tenantId: { $exists: true } }).select("_id").lean();
    if (!takenTenant && !takenUser) return mobile;
  }
  throw new Error("No free owner mobile for Aswin Gold.");
}

async function wipeTenant(code) {
  const existing = await Tenant.findOne({ code }).lean();
  if (!existing) return;
  const tenantId = existing._id;
  const { LedgerEntry, Payment, PaymentIntent, PaymentLink, Scheme, Customer, Counter } =
    await import("../src/models/index.js");
  await LedgerEntry.collection.deleteMany({ tenantId });
  for (const Model of [Payment, PaymentIntent, PaymentLink, Scheme, Customer, SchemePlan, EcommerceBanner, Upload]) {
    await Model.deleteMany({ tenantId });
  }
  await User.deleteMany({ tenantId, type: UserType.TENANT_USER });
  await Branch.deleteMany({ tenantId });
  await Counter.deleteMany({ _id: { $regex: `^${tenantId}:` } });
  await Tenant.deleteOne({ _id: tenantId });
}

async function copyNakshatraSandbox(targetId) {
  const source = await Tenant.findOne({ code: SOURCE_CODE }).select("+integrationSecrets");
  const phonepeSource = source?.integrationSecrets?.phonepe;
  if (!phonepeSource?.clientId) throw new Error(`${SOURCE_CODE} has no PhonePe credentials.`);
  if (String(phonepeSource.environment ?? "").toUpperCase() !== "SANDBOX") {
    throw new Error(`Refusing to copy PhonePe. ${SOURCE_CODE} is ${phonepeSource.environment ?? "unset"}, not SANDBOX.`);
  }
  const messageSource = source.integrationSecrets?.messageCentral;
  if (!messageSource?.customerId) throw new Error(`${SOURCE_CODE} has no Message Central credentials.`);

  const phonepe = JSON.parse(JSON.stringify(phonepeSource));
  phonepe.provider = phonepe.provider ?? "PHONEPE";
  phonepe.environment = "SANDBOX";
  const messageCentral = JSON.parse(JSON.stringify(messageSource));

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
    phonepeEnvironment: "SANDBOX",
    phonepeStatus: phonepe.verificationStatus ?? null,
    otpStatus: messageCentral.verificationStatus ?? null,
  };
}

async function storeImage({ tenantId, ownerId, fileName, purpose, entityType, entityId }) {
  const filePath = path.join(ASSET_DIR, fileName);
  if (!fs.existsSync(filePath)) throw new Error(`Missing asset ${filePath}`);
  const body = fs.readFileSync(filePath);
  const uploadId = createId("upload");
  const objectKey = prefixStorageObjectKey(
    `${tenantId}/${purpose.toLowerCase()}/${uploadId}/${fileName}`,
  );
  await storageProvider.uploadFile({ objectKey, body, contentType: "image/jpeg" });
  await Upload.create({
    _id: uploadId,
    tenantId,
    ownerId,
    purpose,
    fileName,
    contentType: "image/jpeg",
    sizeBytes: body.length,
    objectKey,
    status: UploadStatus.UPLOADED,
    attachedEntityType: entityType,
    attachedEntityId: entityId,
    expiresAt: new Date(Date.now() + 365 * 86_400_000),
  });
  return uploadId;
}

async function enableTestOtp(tenantId) {
  await Tenant.updateOne(
    { _id: tenantId },
    {
      $set: { "operations.playStoreReviewOtpEnabled": true },
      $unset: { goLiveAt: "" },
    },
  );
}

async function clearDemoCustomer(tenantId, customerId) {
  const schemes = await Scheme.find({ tenantId, customerId }).select("_id").lean();
  const schemeIds = schemes.map((row) => row._id);
  if (schemeIds.length) {
    await LedgerEntry.collection.deleteMany({ tenantId, schemeId: { $in: schemeIds } });
    await Payment.collection.deleteMany({ tenantId, schemeId: { $in: schemeIds } });
    await Scheme.collection.deleteMany({ tenantId, _id: { $in: schemeIds } });
  }
  await Customer.collection.deleteOne({ _id: customerId, tenantId });
}

async function seedDemoCustomer(tenant) {
  const takenElsewhere = await Customer.findOne({
    mobile: DEMO_CUSTOMER_MOBILE,
    tenantId: { $ne: tenant._id },
  }).select("_id").lean();
  if (takenElsewhere) {
    throw new Error(`Demo mobile ${DEMO_CUSTOMER_MOBILE} is already a customer on another jeweller.`);
  }
  const existing = await Customer.findOne({ tenantId: tenant._id, mobile: DEMO_CUSTOMER_MOBILE }).lean();
  if (existing) await clearDemoCustomer(tenant._id, existing._id);

  const owner = await User.findOne({
    tenantId: tenant._id,
    role: TenantRole.TENANT_OWNER,
    status: UserStatus.ACTIVE,
  }).lean();
  const branch = await Branch.findOne({ tenantId: tenant._id, isHeadOffice: true }).lean();
  const plan = await SchemePlan.findOne({ tenantId: tenant._id, code: "ASWIN5K", status: SchemePlanStatus.ACTIVE }).lean();
  if (!owner || !branch || !plan) throw new Error("Aswin Gold owner, showroom, or ASWIN5K plan is missing.");

  const customerNumber = await nextSequence(tenant._id, "customer");
  const started = dayjs().subtract(PAID_INSTALLMENTS, "month").startOf("day");
  const customer = await Customer.create({
    _id: createId("customer"),
    tenantId: tenant._id,
    branchId: branch._id,
    customerNumber: `CUS-${String(customerNumber).padStart(6, "0")}`,
    passbookNumber: "ASWIN-PB-0001",
    name: DEMO_CUSTOMER_NAME,
    mobile: DEMO_CUSTOMER_MOBILE,
    status: CustomerStatus.ACTIVE,
    profileCompletedAt: started.toDate(),
    kyc: { status: "VERIFIED", verifiedAt: started.toDate() },
    createdBy: owner._id,
  });

  const ctx = {
    auth: {
      id: owner._id,
      tenantId: tenant._id,
      type: UserType.TENANT_USER,
      role: owner.role,
    },
    scope: { tenantId: tenant._id },
    tenant,
    baseUrl: "/api/v1/admin",
    headers: { "user-agent": "seed-aswin-gold" },
    ip: "127.0.0.1",
    body: {},
    query: {},
    params: {},
  };
  const enrolled = await enrol({
    ...ctx,
    body: {
      customerId: customer._id,
      planId: plan._id,
      branchId: branch._id,
      firstInstallmentMode: "START_NEXT_CYCLE",
      startDate: started.format("YYYY-MM-DD"),
    },
  });
  const schemeId = enrolled._id ?? enrolled.id;
  let scheme = await Scheme.findById(schemeId);
  const dueRows = (scheme.installments ?? []).slice(0, PAID_INSTALLMENTS);
  if (dueRows.length < PAID_INSTALLMENTS) {
    throw new Error(`Scheme schedule has ${dueRows.length} instalments; expected at least ${PAID_INSTALLMENTS}.`);
  }

  for (const row of dueRows) {
    scheme = await Scheme.findById(schemeId);
    const paidAt = dayjs(row.dueDate).hour(11).minute(15).toDate();
    await recordPayment(
      {
        ...ctx,
        body: {
          schemeId,
          amountPaise: scheme.installmentAmountPaise,
          mode: "CASH",
          expectedVersion: scheme.version,
          remarks: `Demo instalment ${row.number}`,
        },
      },
      { paidAt },
    );
  }

  const payments = await Payment.find({
    tenantId: tenant._id,
    schemeId,
    status: PaymentStatus.SUCCESS,
  }).sort({ paidAt: 1 }).lean();
  for (const payment of payments) {
    const paidAt = payment.paidAt ?? new Date();
    await Payment.collection.updateOne(
      { _id: payment._id },
      { $set: { createdAt: paidAt, updatedAt: paidAt } },
    );
    await LedgerEntry.collection.updateOne(
      { tenantId: tenant._id, paymentId: payment._id },
      { $set: { createdAt: paidAt, updatedAt: paidAt } },
    );
  }
  await Scheme.collection.updateOne(
    { _id: schemeId },
    { $set: { createdAt: started.toDate() } },
  );
  await Customer.collection.updateOne(
    { _id: customer._id },
    { $set: { createdAt: started.toDate() } },
  );

  scheme = await Scheme.findById(schemeId).lean();
  const paid = (scheme.installments ?? []).filter((row) => row.status === "PAID").length;
  const total = (scheme.installments ?? []).length || 1;
  return {
    mobile: DEMO_CUSTOMER_MOBILE,
    name: DEMO_CUSTOMER_NAME,
    passbook: "ASWIN-PB-0001",
    plan: plan.code,
    enrollment: scheme.enrollmentNumber,
    paid,
    total,
    progressPercent: Math.round((paid / total) * 100),
    receipts: payments.map((row) => row.receiptNumber).filter(Boolean),
    startDate: scheme.startDate,
    latestPaidAt: payments.at(-1)?.paidAt ?? null,
  };
}

async function main() {
  await connectDatabase();
  if (process.argv.includes("--customer-only")) {
    const tenant = await Tenant.findOne({ code: CODE });
    if (!tenant) throw new Error("Aswin Gold tenant missing. Run npm run seed:aswin-gold first.");
    await enableTestOtp(tenant._id);
    const demo = await seedDemoCustomer(tenant);
    console.log("\n=== Aswin Gold demo customer ===\n");
    console.log(`Customer:     ${demo.name} · ${demo.mobile}`);
    console.log(`OTP:          123456 (test code, after Send OTP)`);
    console.log(`Scheme:       ${demo.enrollment} · ${demo.plan}`);
    console.log(`Progress:     ${demo.paid} of ${demo.total} (${demo.progressPercent}%)`);
    console.log(`Started:      ${demo.startDate}`);
    console.log(`Receipts:     ${demo.receipts.join(", ") || "none"}`);
    console.log("");
    await disconnectDatabase();
    return;
  }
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
    email: "hello@aswin-gold.example",
    status: TenantStatus.ACTIVE,
    address: { line1: "Aswin Gold Showroom", city: "Kochi", state: "Kerala", pincode: "682016" },
    branding: {
      displayName: DISPLAY,
      primaryColor: PRIMARY,
      accentColor: ACCENT,
      splashBackgroundColor: SPLASH,
      splashTagline: "Gold, saved monthly",
      splashEnabled: true,
    },
    customBranding: { enabled: true, updatedAt: new Date() },
    settings: {
      requireKycForEnrolment: false,
      oneActiveSchemePerCustomer: false,
      customerAppMaintenance: false,
    },
    operations: {
      multiSchemePerCustomer: true,
      receiptPrefix: "ASWIN",
      customerSelfEnrolEnabled: true,
      customerSelfRegistrationEnabled: true,
      customerAppWriteEnabled: true,
      customerAppPaymentsEnabled: true,
      schemesEnabled: true,
      ecommerceEnabled: false,
      ecommercePaymentsRolloutEnabled: false,
      digitalMetalsEnabled: false,
      playStoreReviewOtpEnabled: true,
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
    name: "Aswin Gold Showroom",
    address: { line1: "MG Road", city: "Kochi", state: "Kerala", pincode: "682016" },
    isHeadOffice: true,
    active: true,
  });

  await User.create({
    _id: ownerId,
    type: UserType.TENANT_USER,
    tenantId,
    branchId: null,
    role: TenantRole.TENANT_OWNER,
    name: "Aswin Admin",
    mobile: ownerMobile,
    passwordHash,
    mustSetPassword: false,
    status: UserStatus.ACTIVE,
    permissions: ROLE_PERMISSIONS[TenantRole.TENANT_OWNER],
  });

  const plans = [];
  for (const spec of [
    { name: "Aswin Gold 11+1", code: "ASWIN5K", displayName: "₹5,000 Gold Savings", rupees: 5000 },
    { name: "Aswin Diamond 11+1", code: "ASWIN10K", displayName: "₹10,000 Diamond Savings", rupees: 10000 },
  ]) {
    const planBody = validateCompletePlan(fixedPlan(spec));
    const plan = await SchemePlan.create({
      _id: createId("plan"),
      tenantId,
      ...planBody,
      createdBy: ownerId,
      version: 1,
    });
    plans.push(`${plan.code} — ${plan.displayName}`);
  }

  const logoUploadId = await storeImage({
    tenantId,
    ownerId,
    fileName: "logo.jpg",
    purpose: UploadPurpose.TENANT_LOGO,
    entityType: "TENANT_BRANDING",
    entityId: tenantId,
  });
  await Tenant.updateOne(
    { _id: tenantId },
    { $set: { "branding.logoUploadId": logoUploadId, "branding.revision": 2 } },
  );

  for (const banner of BANNERS) {
    const bannerId = createId("ebnr");
    const imageUploadId = await storeImage({
      tenantId,
      ownerId,
      fileName: banner.file,
      purpose: UploadPurpose.ECOMMERCE_BANNER_IMAGE,
      entityType: "ECOMMERCE_BANNER",
      entityId: bannerId,
    });
    await EcommerceBanner.create({
      _id: bannerId,
      tenantId,
      title: banner.title,
      subtitle: banner.subtitle,
      imageUploadId,
      placement: EcommerceBannerPlacement.HOME,
      displayOrder: banner.displayOrder,
      status: EcommerceBannerStatus.PUBLISHED,
      destinationType: EcommerceBannerDestination.SCHEMES,
      version: 1,
    });
  }

  const copied = await copyNakshatraSandbox(tenantId);
  const demo = await seedDemoCustomer(await Tenant.findById(tenantId));

  console.log("\n=== Aswin Gold ready ===\n");
  console.log(`Tenant code:  ${CODE}`);
  console.log(`Portal login: ${ownerMobile} / ${OWNER_PASSWORD}`);
  console.log(`Customer app: /customer/${CODE.toLowerCase()}/login`);
  console.log(`Demo customer:${demo.name} · ${demo.mobile} · OTP 123456`);
  console.log(`Scheme:       ${demo.enrollment} · ${demo.paid} of ${demo.total} (${demo.progressPercent}%) from ${demo.startDate}`);
  console.log(`Receipts:     ${demo.receipts.join(", ") || "none"}`);
  console.log(`Theme:        ${PRIMARY} / ${ACCENT}`);
  console.log(`Plans:        ${plans.join(" · ")}`);
  console.log(`Banners:      ${BANNERS.length} home banners → schemes`);
  console.log(`PhonePe:      ${copied.phonepeEnvironment} (${copied.phonepeStatus ?? "copied"}) from ${SOURCE_CODE}`);
  console.log(`OTP:          test code 123456, plus Message Central from ${SOURCE_CODE}`);
  console.log("Shop:         off\n");

  await disconnectDatabase();
}

main().catch(async (err) => {
  console.error(err);
  await disconnectDatabase().catch(() => {});
  process.exit(1);
});
