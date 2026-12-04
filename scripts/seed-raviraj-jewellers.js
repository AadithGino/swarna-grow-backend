/**
 * Raviraj Jewellers — gold savings schemes + ecommerce. No advance booking.
 *
 * Usage: npm run seed:raviraj-jewellers
 *        npm run seed:raviraj-jewellers -- --branding-only
 * Login: tenant RAVIRAJ · mobile printed at end · password 2026
 * Customer: /customer/raviraj
 */
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import argon2 from "argon2";
import sharp from "sharp";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import {
  BillingCycle,
  EcommerceBannerDestination,
  EcommerceBannerPlacement,
  EcommerceBannerStatus,
  PlanTier,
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
import { today } from "../src/lib/date.js";
import { prefixStorageObjectKey, storageProvider } from "../src/integrations/storage.provider.js";
import {
  Branch,
  EcommerceBanner,
  EcommerceFulfilmentSettings,
  GoldRate,
  SchemePlan,
  SubscriptionPlan,
  Tenant,
  Upload,
  User,
} from "../src/models/index.js";
import { DEMO_TAX_CLASSIFICATION } from "./lib/ecommerce-demo-tax.js";
import { demoCheckoutTaxConfigBody } from "./lib/ecommerce-demo-checkout.js";
import { cloneEcommerceCatalog } from "./lib/clone-ecommerce-catalog.js";
import { copyTenantIntegrationSecrets } from "./lib/copy-tenant-integration-secrets.js";
import { flexiCashPlan, smartGoldPlan } from "./seed-wavoo-jewellers.js";

const CODE = "RAVIRAJ";
const NAME = "Raviraj Jewellers";
const DISPLAY = "Raviraj Jewellers";
const OWNER_PASSWORD = process.env.RAVIRAJ_OWNER_PASSWORD?.trim() || "2026";
const ASSETS =
  "/Users/aadithgino/.cursor/projects/Users-aadithgino-Developer-Swarna-Grow-swarnagrow-backend/assets";
const LOGO_PATH = `${ASSETS}/raviraj-mark.png`;
const GOLD_RATE_PAISE = Number(process.env.RAVIRAJ_GOLD_RATE_PAISE ?? 725_000);
const BRANDING_ONLY = process.argv.includes("--branding-only");

const SCHEME_BANNERS = [
  { file: `${ASSETS}/raviraj-banner-brand.jpg`, title: "Raviraj Jewellers", subtitle: "Heritage gold craft" },
  { file: `${ASSETS}/raviraj-banner-scheme.jpg`, title: "Gold savings", subtitle: "Flexi plan · 11 months" },
];
const SHOP_BANNERS = [
  { file: `${ASSETS}/raviraj-banner-shop.jpg`, title: "Shop online", subtitle: "Necklaces · bangles · earrings" },
];

async function ensureMarkPng() {
  const jpg = `${ASSETS}/raviraj-mark.jpg`;
  if (!fs.existsSync(LOGO_PATH) && fs.existsSync(jpg)) {
    await sharp(jpg)
      .resize(512, 512, { fit: "contain", background: { r: 92, g: 15, b: 24 } })
      .png()
      .toFile(LOGO_PATH);
  }
  for (const banner of [...SCHEME_BANNERS, ...SHOP_BANNERS]) {
    if (!fs.existsSync(banner.file)) continue;
    const tmp = `${banner.file}.tmp.jpg`;
    await sharp(banner.file).resize(1280, 720, { fit: "cover", position: "centre" }).jpeg({ quality: 92 }).toFile(tmp);
    fs.renameSync(tmp, banner.file);
  }
}

async function pickOwnerMobile() {
  const start = Number(process.env.RAVIRAJ_OWNER_MOBILE?.trim() || "9847099801");
  for (let i = 0; i < 40; i += 1) {
    const mobile = String(start + i);
    const taken = await Tenant.findOne({
      code: { $ne: CODE },
      $or: [{ mobile }, { mobile: `+91${mobile}` }, { supportNumber: mobile }],
    })
      .select("_id")
      .lean();
    if (!taken) return mobile;
  }
  throw new Error("No free owner mobile for Raviraj.");
}

async function wipeTenant(code) {
  const existing = await Tenant.findOne({ code }).lean();
  if (!existing) return;
  const tenantId = existing._id;
  const models = await import("../src/models/index.js");
  await models.LedgerEntry.collection.deleteMany({ tenantId });
  const deletable = [
    models.Payment,
    models.PaymentIntent,
    models.PaymentLink,
    models.Scheme,
    models.Redemption,
    models.Customer,
    models.SchemePlan,
    models.GoldRate,
    models.EcommerceProduct,
    models.EcommerceCategory,
    models.EcommerceInventory,
    models.EcommerceBanner,
    models.EcommerceFulfilmentSettings,
    models.Upload,
  ];
  for (const Model of deletable) {
    await Model.deleteMany({ tenantId });
  }
  await User.deleteMany({ tenantId, type: UserType.TENANT_USER });
  await Branch.deleteMany({ tenantId });
  await models.Counter.deleteMany({ _id: { $regex: `^${tenantId}:` } });
  await Tenant.deleteOne({ _id: tenantId });
}

async function attachLogo(tenant, ownerId) {
  if (!fs.existsSync(LOGO_PATH)) return false;
  const body = fs.readFileSync(LOGO_PATH);
  const uploadId = createId("upload");
  const objectKey = prefixStorageObjectKey(
    `${tenant._id}/${UploadPurpose.TENANT_LOGO.toLowerCase()}/${uploadId}/raviraj-mark.png`,
  );
  await storageProvider.uploadFile({ objectKey, body, contentType: "image/png" });
  await Upload.create({
    _id: uploadId,
    tenantId: tenant._id,
    ownerId,
    purpose: UploadPurpose.TENANT_LOGO,
    fileName: "raviraj-mark.png",
    contentType: "image/png",
    sizeBytes: body.length,
    objectKey,
    status: UploadStatus.UPLOADED,
    attachedEntityType: "TENANT_BRANDING",
    attachedEntityId: tenant._id,
    expiresAt: new Date(Date.now() + 365 * 86_400_000),
  });
  tenant.branding = {
    ...(tenant.branding?.toObject?.() ?? tenant.branding ?? {}),
    logoUploadId: uploadId,
    displayName: DISPLAY,
    primaryColor: "#7A1530",
    accentColor: "#D4A832",
    splashBackgroundColor: "#5C0F18",
    splashTagline: "Heritage gold craft",
  };
  tenant.markModified("branding");
  tenant.version = Number(tenant.version ?? 0) + 1;
  await tenant.save();
  return true;
}

async function publishBanners(tenantId, ownerId) {
  await EcommerceBanner.deleteMany({ tenantId });
  const rows = [];
  let order = 0;
  const push = async (banner, placement, destinationType) => {
    if (!fs.existsSync(banner.file)) return;
    const body = fs.readFileSync(banner.file);
    const uploadId = createId("upload");
    const objectKey = prefixStorageObjectKey(
      `${tenantId}/${UploadPurpose.ECOMMERCE_BANNER_IMAGE.toLowerCase()}/${uploadId}/raviraj-banner-${order}.jpg`,
    );
    await storageProvider.uploadFile({ objectKey, body, contentType: "image/jpeg" });
    await Upload.create({
      _id: uploadId,
      tenantId,
      ownerId,
      purpose: UploadPurpose.ECOMMERCE_BANNER_IMAGE,
      fileName: `raviraj-banner-${order}.jpg`,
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
      placement,
      displayOrder: order,
      status: EcommerceBannerStatus.PUBLISHED,
      destinationType,
      version: 1,
    });
    order += 1;
  };
  for (const b of SCHEME_BANNERS) {
    await push(b, EcommerceBannerPlacement.HOME, EcommerceBannerDestination.SCHEMES);
  }
  for (const b of SHOP_BANNERS) {
    await push(b, EcommerceBannerPlacement.SHOP, EcommerceBannerDestination.SHOP);
  }
  if (rows.length) await EcommerceBanner.insertMany(rows);
  return rows.length;
}

async function ensureFulfilment(tenantId, branchId) {
  const existing = await EcommerceFulfilmentSettings.findOne({ tenantId }).lean();
  if (existing) return;
  const checkoutTaxConfig = demoCheckoutTaxConfigBody({
    itemClassification: DEMO_TAX_CLASSIFICATION,
    registeredState: "Tamil Nadu",
    extraDestinationStates: ["Kerala", "Karnataka"],
  });
  checkoutTaxConfig.sellerLegalName = NAME;
  checkoutTaxConfig.deliveryAllPincodes = true;
  await EcommerceFulfilmentSettings.create({
    _id: createId("eful"),
    tenantId,
    pickupEnabled: true,
    pickupBranchIds: [branchId],
    deliveryEnabled: true,
    deliveryChargePaise: 0,
    serviceablePincodes: [],
    maxCartLines: 50,
    maxQuantityPerLine: 99,
    schemeCheckoutEnabled: true,
    codEnabled: false,
    codPincodes: [],
    requireCourierTrackingForShipped: false,
    storePolicies: {
      version: 1,
      publishedAt: new Date(),
      shippingPolicyText: "Raviraj Jewellers ships insured jewellery across India. Pickup available at the Coimbatore showroom.",
      shippingPolicyApprovedAt: new Date(),
      returnsPolicyText: "Returns per showroom policy; contact support for made-to-order pieces.",
      returnsPolicyApprovedAt: new Date(),
      cancellationPolicyText: "Cancel before dispatch; after shipping, standard return rules apply.",
      cancellationPolicyApprovedAt: new Date(),
      refundContactPolicyText: "Refund queries: use the support number on your receipt.",
      refundContactPolicyApprovedAt: new Date(),
    },
    checkoutTaxConfig,
  });
}

async function brandingOnly() {
  await connectDatabase();
  await ensureMarkPng();
  const tenant = await Tenant.findOne({ code: CODE });
  if (!tenant) throw new Error(`${CODE} not found — run full seed first.`);
  const owner = await User.findOne({
    tenantId: tenant._id,
    type: UserType.TENANT_USER,
    role: TenantRole.TENANT_OWNER,
  }).lean();
  if (!owner) throw new Error("Owner missing.");
  await attachLogo(tenant, owner._id);
  const n = await publishBanners(tenant._id, owner._id);
  console.log(`\n=== RAVIRAJ branding refresh ===\nLogo + ${n} banners\n`);
  await disconnectDatabase();
}

async function main() {
  if (BRANDING_ONLY) {
    await brandingOnly();
    return;
  }
  await ensureMarkPng();
  await connectDatabase();
  await wipeTenant(CODE);

  const growthPlan =
    (await SubscriptionPlan.findOne({ tier: PlanTier.GROWTH, active: true }).lean())
    ?? (await SubscriptionPlan.findById("splan_growth").lean());
  const planFeaturesSnapshot = {
    ...DEFAULT_PLAN_FEATURES[PlanTier.GROWTH],
    ecommerce: true,
    ecommercePayments: true,
    digitalMetals: false,
    customerSelfEnrol: true,
    flexibleScheme: false,
    goldWeightScheme: true,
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
    email: "store@ravirajjewellers.example",
    status: TenantStatus.ACTIVE,
    goLiveAt: new Date(),
    address: {
      line1: NAME,
      city: "Coimbatore",
      state: "Tamil Nadu",
      pincode: "641001",
    },
    branding: {
      displayName: DISPLAY,
      primaryColor: "#7A1530",
      accentColor: "#D4A832",
      splashBackgroundColor: "#5C0F18",
      splashTagline: "Heritage gold craft",
    },
    settings: {
      requireKycForEnrolment: false,
      oneActiveSchemePerCustomer: false,
      customerAppMaintenance: false,
    },
    operations: {
      multiSchemePerCustomer: true,
      receiptPrefix: "RVR",
      customerSelfEnrolEnabled: true,
      customerSelfRegistrationEnabled: true,
      customerAppWriteEnabled: true,
      customerAppPaymentsEnabled: true,
      schemesEnabled: true,
      ecommerceEnabled: true,
      ecommercePaymentsRolloutEnabled: true,
      digitalMetalsEnabled: false,
      termsAndConditions: flexiCashPlan().termsText,
    },
    featureFlags: {
      customerAppEnabled: true,
      customerSelfEnrol: true,
      staffAppEnabled: true,
      onlinePayments: true,
      flexibleScheme: false,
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
        schemePlans: 10,
        whatsappMessages: 2000,
      },
      planFeaturesSnapshot,
      featureOverrides: { digitalMetals: false },
    },
  });

  await Branch.create({
    _id: branchId,
    tenantId,
    code: "MAIN",
    name: "Raviraj Main",
    address: { line1: "Showroom", city: "Coimbatore", state: "Tamil Nadu", pincode: "641001" },
    isHeadOffice: true,
    active: true,
  });

  await User.create({
    _id: ownerId,
    type: UserType.TENANT_USER,
    tenantId,
    branchId: null,
    role: TenantRole.TENANT_OWNER,
    name: "Raviraj Admin",
    mobile: ownerMobile,
    passwordHash,
    mustSetPassword: false,
    status: UserStatus.ACTIVE,
    permissions: ROLE_PERMISSIONS[TenantRole.TENANT_OWNER],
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

  for (const body of [flexiCashPlan(), smartGoldPlan()]) {
    await SchemePlan.create({
      _id: createId("plan"),
      tenantId,
      ...body,
      createdBy: ownerId,
      version: 1,
    });
  }

  let integrationSource = null;
  for (const sourceCode of ["EVOLUXE", "WAVOO", "HAPPYGOLD", "KAIRALI"]) {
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

  const tenant = await Tenant.findById(tenantId);
  await attachLogo(tenant, ownerId).catch((err) => console.warn(`Logo: ${err.message}`));
  const bannerCount = await publishBanners(tenantId, ownerId).catch((err) => console.warn(`Banners: ${err.message}`));

  await ensureFulfilment(tenantId, branchId);

  const source = await Tenant.findOne({ code: "WAVOO" }).lean();
  let catalog = { products: 0, categories: 0, images: 0 };
  if (source) {
    const taxSource = await import("../src/models/index.js").then((m) =>
      m.EcommerceTaxSettings.findOne({ tenantId: source._id }).lean(),
    );
    if (taxSource) {
      const taxRow = JSON.parse(JSON.stringify(taxSource));
      delete taxRow._id;
      taxRow._id = createId("etax");
      taxRow.tenantId = tenantId;
      taxRow.version = 1;
      taxRow.updatedBy = ownerId;
      const { EcommerceTaxSettings } = await import("../src/models/index.js");
      await EcommerceTaxSettings.create(taxRow);
    }
    catalog = await cloneEcommerceCatalog({
      sourceTenantId: source._id,
      targetTenantId: tenantId,
      ownerId,
      slugRewrite: { fromPrefix: "wavoo-", toPrefix: "raviraj-" },
      skuRewrite: { fromPrefix: "WAV-", toPrefix: "RVR-" },
    });
  } else {
    console.warn("WAVOO not found — run npm run patch:raviraj-catalog-from-wavoo after seeding WAVOO.");
  }

  console.log("\n=== Raviraj Jewellers ready ===\n");
  console.log(`Tenant code:  ${CODE}`);
  console.log(`Portal login: ${ownerMobile} / ${OWNER_PASSWORD}`);
  console.log(`Customer app: /customer/raviraj`);
  console.log(`Plans:        WAVOOFLEXI-style cash · WAVOOSMART gold weight`);
  console.log(`Gold rate:    ₹${(GOLD_RATE_PAISE / 100).toFixed(0)} / g (22K)`);
  console.log(
    integrationSource
      ? `Integrations: PhonePe + OTP from ${integrationSource}`
      : "Integrations: configure in platform",
  );
  console.log(`Logo/banners: logo uploaded · ${bannerCount ?? 0} campaign banners`);
  console.log(`Ecommerce:    ${catalog.products} products · ${catalog.categories} categories`);
  console.log("Advance booking: off (no booking policy assignments)");
  console.log();

  await disconnectDatabase();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch(async (err) => {
    console.error(err);
    await disconnectDatabase();
    process.exit(1);
  });
}