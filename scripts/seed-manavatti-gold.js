/**
 * Manavatti Gold & Diamonds — schemes only (cash + weight). No shop, no advance booking.
 *
 * Usage: npm run seed:manavatti-gold
 * Login: tenant MANAVATTI · mobile printed at end · password 2026
 * Customer: /customer/manavatti/login
 */
import fs from "node:fs";
import argon2 from "argon2";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import {
  BillingCycle,
  EcommerceBannerDestination,
  EcommerceBannerPlacement,
  EcommerceBannerStatus,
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
import { today } from "../src/lib/date.js";
import { prefixStorageObjectKey, storageProvider } from "../src/integrations/storage.provider.js";
import {
  Branch,
  EcommerceBanner,
  GoldRate,
  SchemePlan,
  SubscriptionPlan,
  Tenant,
  Upload,
  User,
} from "../src/models/index.js";
import { copyTenantIntegrationSecrets } from "./lib/copy-tenant-integration-secrets.js";
import {
  buildManavattiCashPlan,
  buildManavattiWeightPlan,
} from "./lib/manavatti-gold-plans.js";

const CODE = "MANAVATTI";
const NAME = "MANAVATTI GOLD & DIAMONDS";
const DISPLAY = "Manavatti";
const OWNER_PASSWORD = process.env.MANAVATTI_OWNER_PASSWORD?.trim() || "2026";
const ASSETS = "/Users/aadithgino/.cursor/projects/Users-aadithgino-Developer-Swarna-Grow-swarnagrow-backend/assets";
const LOGO_PATH = `${ASSETS}/manavatti-mark.png`;
const BANNER_FILES = [
  {
    file: `${ASSETS}/manavatti-banner-brand.jpg`,
    title: "Manavatti",
    subtitle: "Gold & diamonds",
  },
  {
    file: `${ASSETS}/manavatti-banner-cash.jpg`,
    title: "Cash savings",
    subtitle: "Monthly plans · full making charge waiver",
  },
  {
    file: `${ASSETS}/manavatti-banner-weight.jpg`,
    title: "Gold weight",
    subtitle: "Flexible payments · locked rates",
  },
];
const GOLD_RATE_PAISE = Number(process.env.MANAVATTI_GOLD_RATE_PAISE ?? 725_000);
const BRANDING_ONLY = process.argv.includes("--branding-only");

async function pickOwnerMobile(existingTenantId) {
  if (existingTenantId) {
    const owner = await User.findOne({
      tenantId: existingTenantId,
      type: UserType.TENANT_USER,
      role: TenantRole.TENANT_OWNER,
    }).lean();
    if (owner?.mobile) return String(owner.mobile).replace(/\D/g, "").slice(-10);
  }
  const start = Number(process.env.MANAVATTI_OWNER_MOBILE?.trim() || "9847099401");
  for (let i = 0; i < 40; i += 1) {
    const mobile = String(start + i);
    const taken = await Tenant.findOne({
      code: { $ne: CODE },
      $or: [{ mobile }, { mobile: `+91${mobile}` }, { supportNumber: mobile }],
    }).select("_id").lean();
    if (!taken) return mobile;
  }
  throw new Error("No free owner mobile for Manavatti.");
}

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
    Upload,
  } = await import("../src/models/index.js");
  await LedgerEntry.collection.deleteMany({ tenantId });
  for (const Model of [Payment, PaymentIntent, PaymentLink, Scheme, Redemption, Customer, SchemePlan, GoldRate]) {
    await Model.deleteMany({ tenantId });
  }
  await Upload.deleteMany({ tenantId, purpose: UploadPurpose.TENANT_LOGO });
  await User.deleteMany({ tenantId, type: UserType.TENANT_USER });
  await Branch.deleteMany({ tenantId });
  await Counter.deleteMany({ _id: { $regex: `^${tenantId}:` } });
  await Tenant.deleteOne({ _id: tenantId });
}

async function publishSchemeHomeBanners(tenantId, ownerId) {
  await EcommerceBanner.deleteMany({ tenantId });
  const rows = [];
  for (const [index, banner] of BANNER_FILES.entries()) {
    if (!fs.existsSync(banner.file)) continue;
    const body = fs.readFileSync(banner.file);
    const uploadId = createId("upload");
    const objectKey = prefixStorageObjectKey(
      `${tenantId}/${UploadPurpose.ECOMMERCE_BANNER_IMAGE.toLowerCase()}/${uploadId}/banner-${index + 1}.jpg`,
    );
    await storageProvider.uploadFile({
      objectKey,
      body,
      contentType: "image/jpeg",
    });
    await Upload.create({
      _id: uploadId,
      tenantId,
      ownerId,
      purpose: UploadPurpose.ECOMMERCE_BANNER_IMAGE,
      fileName: `manavatti-banner-${index + 1}.jpg`,
      contentType: "image/jpeg",
      sizeBytes: body.length,
      objectKey,
      status: UploadStatus.UPLOADED,
      attachedEntityType: "ECOMMERCE_BANNER",
      expiresAt: new Date(Date.now() + 365 * 86_400_000),
    });
    rows.push({
      _id: createId("ebnr"),
      tenantId,
      title: banner.title,
      subtitle: banner.subtitle,
      imageUploadId: uploadId,
      placement: EcommerceBannerPlacement.HOME,
      displayOrder: index,
      status: EcommerceBannerStatus.PUBLISHED,
      destinationType: EcommerceBannerDestination.SCHEMES,
      version: 1,
    });
  }
  if (rows.length) await EcommerceBanner.insertMany(rows);
  return rows.length;
}

async function attachLogo(tenant, ownerId) {
  if (!fs.existsSync(LOGO_PATH)) return false;
  const body = fs.readFileSync(LOGO_PATH);
  const uploadId = createId("upload");
  const objectKey = prefixStorageObjectKey(
    `${tenant._id}/${UploadPurpose.TENANT_LOGO.toLowerCase()}/${uploadId}/manavatti-mark.png`,
  );
  await storageProvider.uploadFile({ objectKey, body, contentType: "image/png" });
  await Upload.create({
    _id: uploadId,
    tenantId: tenant._id,
    ownerId,
    purpose: UploadPurpose.TENANT_LOGO,
    fileName: "manavatti-mark.png",
    contentType: "image/png",
    sizeBytes: body.length,
    objectKey,
    status: UploadStatus.UPLOADED,
    attachedEntityType: "TENANT_BRANDING",
    attachedEntityId: tenant._id,
    expiresAt: new Date(Date.now() + 365 * 86_400_000),
  });
  tenant.branding = { ...(tenant.branding?.toObject?.() ?? tenant.branding ?? {}), logoUploadId: uploadId };
  tenant.markModified("branding");
  tenant.version = Number(tenant.version ?? 0) + 1;
  await tenant.save();
  return true;
}

async function brandingOnly() {
  await connectDatabase();
  const tenant = await Tenant.findOne({ code: CODE });
  if (!tenant) throw new Error(`${CODE} not found — run full seed first.`);
  const owner = await User.findOne({
    tenantId: tenant._id,
    type: UserType.TENANT_USER,
    role: TenantRole.TENANT_OWNER,
  }).lean();
  if (!owner) throw new Error("Owner user missing.");
  await Upload.deleteMany({ tenantId: tenant._id, purpose: UploadPurpose.TENANT_LOGO });
  const logoAttached = await attachLogo(tenant, owner._id);
  const bannerCount = await publishSchemeHomeBanners(tenant._id, owner._id);
  console.log(`\n=== MANAVATTI branding refresh ===`);
  console.log(`Logo:    ${logoAttached ? "uploaded" : "skipped"}`);
  console.log(`Banners: ${bannerCount} published (scheme home)\n`);
  await disconnectDatabase();
}

async function main() {
  if (BRANDING_ONLY) {
    await brandingOnly();
    return;
  }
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
    flexibleScheme: true,
    goldWeightScheme: true,
    onlinePayments: true,
  };

  const ownerMobile = await pickOwnerMobile(null);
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
    email: "store@manavatti.example",
    status: TenantStatus.ACTIVE,
    goLiveAt: new Date(),
    address: {
      line1: NAME,
      city: "Thrissur",
      state: "Kerala",
      pincode: "680001",
    },
    branding: {
      displayName: DISPLAY,
      primaryColor: "#0F3D35",
      accentColor: "#C9A24B",
      splashBackgroundColor: "#0F3D35",
      splashTagline: "Gold & diamonds",
    },
    settings: {
      requireKycForEnrolment: false,
      oneActiveSchemePerCustomer: false,
      customerAppMaintenance: false,
    },
    operations: {
      multiSchemePerCustomer: true,
      receiptPrefix: "MAN",
      customerSelfEnrolEnabled: true,
      customerSelfRegistrationEnabled: true,
      customerAppWriteEnabled: true,
      customerAppPaymentsEnabled: true,
      schemesEnabled: true,
      ecommerceEnabled: false,
      ecommercePaymentsRolloutEnabled: false,
      digitalMetalsEnabled: false,
      termsAndConditions: buildManavattiCashPlan().termsText,
    },
    featureFlags: {
      customerAppEnabled: true,
      customerSelfEnrol: true,
      staffAppEnabled: true,
      onlinePayments: true,
      flexibleScheme: true,
      goldWeightScheme: true,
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
      featureOverrides: {
        ecommerce: false,
        ecommercePayments: false,
        digitalMetals: false,
      },
    },
  });

  await Branch.create({
    _id: branchId,
    tenantId,
    code: "MAIN",
    name: "Manavatti Main",
    address: { line1: "Showroom", city: "Thrissur", state: "Kerala", pincode: "680001" },
    isHeadOffice: true,
    active: true,
  });

  await User.create({
    _id: ownerId,
    type: UserType.TENANT_USER,
    tenantId,
    branchId: null,
    role: TenantRole.TENANT_OWNER,
    name: "Manavatti Admin",
    mobile: ownerMobile,
    passwordHash,
    mustSetPassword: false,
    status: UserStatus.ACTIVE,
    permissions: ROLE_PERMISSIONS[TenantRole.TENANT_OWNER],
  });

  const integrationFallbacks = ["EVOLUXE", "HAPPYGOLD", "SPRINGGOLD", "SAARK", "KAIRALI"];
  let integrationSource = null;
  for (const sourceCode of integrationFallbacks) {
    try {
      await copyTenantIntegrationSecrets({
        sourceCode,
        targetCode: CODE,
        preserveTargetEcommerce: true,
      });
      integrationSource = sourceCode;
      break;
    } catch (err) {
      console.warn(`${sourceCode} integrations unavailable (${err.message}).`);
    }
  }
  if (!integrationSource) {
    console.warn("No integration source copied — configure PhonePe/OTP manually in tenant settings.");
  }

  const tenant = await Tenant.findById(tenantId);
  const logoAttached = await attachLogo(tenant, ownerId).catch((err) => {
    console.warn(`Logo upload skipped: ${err.message}`);
    return false;
  });
  const bannerCount = await publishSchemeHomeBanners(tenantId, ownerId).catch((err) => {
    console.warn(`Banners skipped: ${err.message}`);
    return 0;
  });

  await GoldRate.create({
    _id: createId("goldRate"),
    tenantId,
    branchId: null,
    ratePerGramPaise: GOLD_RATE_PAISE,
    effectiveDate: today(),
    purity: "22K",
    source: "MANUAL",
    enteredBy: ownerId,
  });

  const planBodies = [buildManavattiCashPlan(), buildManavattiWeightPlan()];
  const plans = [];
  for (const raw of planBodies) {
    const body = validateCompletePlan(raw);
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

  console.log("\n=== MANAVATTI GOLD & DIAMONDS ready ===\n");
  console.log(`Tenant code:  ${CODE}`);
  console.log(`Portal login: ${ownerMobile} / ${OWNER_PASSWORD}`);
  console.log(`Customer app: /customer/${CODE.toLowerCase()}`);
  console.log(`Plans:        ${plans.map((p) => `${p.code} — ${p.displayName ?? p.name}`).join("; ")}`);
  console.log(`Gold rate:    ₹${(GOLD_RATE_PAISE / 100).toFixed(0)} / g (22K)`);
  console.log(
    integrationSource
      ? `Integrations: PhonePe + OTP from ${integrationSource}`
      : "Integrations: not copied (configure in portal)",
  );
  console.log(`Logo:         ${logoAttached ? "uploaded" : "not uploaded"}`);
  console.log(`Banners:      ${bannerCount} scheme home`);
  console.log("Shop:         off · advance booking off\n");

  await disconnectDatabase();
}

main().catch(async (err) => {
  console.error(err);
  await disconnectDatabase();
  process.exit(1);
});