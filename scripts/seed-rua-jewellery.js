/**
 * RUA — ecommerce only (custom gold & silver). No schemes, no advance booking.
 *
 * Usage: npm run seed:rua-jewellery
 *        npm run seed:rua-jewellery -- --branding-only
 * Login: tenant RUA · mobile printed at end · password 2026
 * Customer shop: /customer/rua/shop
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
import { prefixStorageObjectKey, storageProvider } from "../src/integrations/storage.provider.js";
import {
  Branch,
  EcommerceBanner,
  EcommerceFulfilmentSettings,
  EcommerceTaxSettings,
  SubscriptionPlan,
  Tenant,
  Upload,
  User,
} from "../src/models/index.js";
import { DEMO_TAX_CLASSIFICATION } from "./lib/ecommerce-demo-tax.js";
import { demoCheckoutTaxConfigBody } from "./lib/ecommerce-demo-checkout.js";
import { cloneEcommerceCatalog } from "./lib/clone-ecommerce-catalog.js";
import { copyTenantIntegrationSecrets } from "./lib/copy-tenant-integration-secrets.js";

const CODE = "RUA";
const NAME = "RUA";
const DISPLAY = "RUA";
const TAGLINE = "Redefining custom jewellery";
const OWNER_PASSWORD = process.env.RUA_OWNER_PASSWORD?.trim() || "2026";
const ASSETS =
  "/Users/aadithgino/.cursor/projects/Users-aadithgino-Developer-Swarna-Grow-swarnagrow-backend/assets";
const LOGO_PATH = `${ASSETS}/rua-mark.png`;
const BRANDING_ONLY = process.argv.includes("--branding-only");
const SOURCE_CODE = "WAVOO";

const SHOP_BANNERS = [
  { file: `${ASSETS}/rua-banner-brand.jpg`, title: "RUA", subtitle: "Gold & silver · custom craft" },
  { file: `${ASSETS}/rua-banner-shop.jpg`, title: "Shop the collection", subtitle: TAGLINE },
];

const BG = { r: 3, g: 20, b: 12 };
const SOURCE_ART = `${ASSETS}/image-1e6b53f9-0522-4c8c-84da-6a6c5062ff39.png`;

async function ensureAssets() {
  if (fs.existsSync(SOURCE_ART)) {
    const meta = await sharp(SOURCE_ART).metadata();
    const cropH = Math.round(meta.height * 0.58);
    await sharp(SOURCE_ART)
      .extract({ left: 0, top: 0, width: meta.width, height: cropH })
      .resize(512, 512, { fit: "contain", background: BG })
      .png()
      .toFile(LOGO_PATH);

    const fitted = await sharp(SOURCE_ART).resize(1280, 720, { fit: "inside" }).toBuffer();
    const fm = await sharp(fitted).metadata();
    const left = Math.round((1280 - (fm.width ?? 1280)) / 2);
    const top = Math.round((720 - (fm.height ?? 720)) / 2);
    const brandOut = SHOP_BANNERS[0].file;
    await sharp({ create: { width: 1280, height: 720, channels: 3, background: BG } })
      .composite([{ input: fitted, left, top }])
      .jpeg({ quality: 93 })
      .toFile(`${brandOut}.tmp.jpg`);
    fs.renameSync(`${brandOut}.tmp.jpg`, brandOut);
  } else if (!fs.existsSync(LOGO_PATH) && fs.existsSync(`${ASSETS}/rua-mark.jpg`)) {
    await sharp(`${ASSETS}/rua-mark.jpg`)
      .resize(512, 512, { fit: "contain", background: BG })
      .png()
      .toFile(LOGO_PATH);
  }
  for (const banner of SHOP_BANNERS) {
    if (!fs.existsSync(banner.file)) continue;
    const tmp = `${banner.file}.tmp.jpg`;
    await sharp(banner.file).resize(1280, 720, { fit: "cover", position: "centre" }).jpeg({ quality: 92 }).toFile(tmp);
    fs.renameSync(tmp, banner.file);
  }
}

async function pickOwnerMobile() {
  const start = Number(process.env.RUA_OWNER_MOBILE?.trim() || "9847099851");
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
  throw new Error("No free owner mobile for RUA.");
}

async function wipeTenant(code) {
  const existing = await Tenant.findOne({ code }).lean();
  if (!existing) return;
  const tenantId = existing._id;
  const models = await import("../src/models/index.js");
  const deletable = [
    models.EcommerceProduct,
    models.EcommerceCategory,
    models.EcommerceInventory,
    models.EcommerceBanner,
    models.EcommerceFulfilmentSettings,
    models.EcommerceTaxSettings,
    models.EcommerceGoldRate,
    models.SchemePlan,
    models.Scheme,
    models.Customer,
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
    `${tenant._id}/${UploadPurpose.TENANT_LOGO.toLowerCase()}/${uploadId}/rua-mark.png`,
  );
  await storageProvider.uploadFile({ objectKey, body, contentType: "image/png" });
  await Upload.create({
    _id: uploadId,
    tenantId: tenant._id,
    ownerId,
    purpose: UploadPurpose.TENANT_LOGO,
    fileName: "rua-mark.png",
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
    primaryColor: "#03140C",
    accentColor: "#C9A227",
    splashBackgroundColor: "#03140C",
    splashTagline: TAGLINE,
  };
  tenant.markModified("branding");
  tenant.version = Number(tenant.version ?? 0) + 1;
  await tenant.save();
  return true;
}

async function publishShopBanners(tenantId, ownerId) {
  await EcommerceBanner.deleteMany({ tenantId });
  const rows = [];
  let order = 0;
  for (const banner of SHOP_BANNERS) {
    if (!fs.existsSync(banner.file)) continue;
    const body = fs.readFileSync(banner.file);
    const uploadId = createId("upload");
    const objectKey = prefixStorageObjectKey(
      `${tenantId}/${UploadPurpose.ECOMMERCE_BANNER_IMAGE.toLowerCase()}/${uploadId}/rua-banner-${order}.jpg`,
    );
    await storageProvider.uploadFile({ objectKey, body, contentType: "image/jpeg" });
    await Upload.create({
      _id: uploadId,
      tenantId,
      ownerId,
      purpose: UploadPurpose.ECOMMERCE_BANNER_IMAGE,
      fileName: `rua-banner-${order}.jpg`,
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
      placement: EcommerceBannerPlacement.BOTH,
      displayOrder: order,
      status: EcommerceBannerStatus.PUBLISHED,
      destinationType: EcommerceBannerDestination.SHOP,
      version: 1,
    });
    order += 1;
  }
  if (rows.length) await EcommerceBanner.insertMany(rows);
  return rows.length;
}

const INDIAN_STATES_AND_UTS = [
  "Andhra Pradesh", "Arunachal Pradesh", "Assam", "Bihar", "Chhattisgarh", "Goa", "Gujarat",
  "Haryana", "Himachal Pradesh", "Jharkhand", "Karnataka", "Kerala", "Madhya Pradesh",
  "Maharashtra", "Manipur", "Meghalaya", "Mizoram", "Nagaland", "Odisha", "Punjab", "Rajasthan",
  "Sikkim", "Tamil Nadu", "Telangana", "Tripura", "Uttar Pradesh", "Uttarakhand", "West Bengal",
  "Andaman and Nicobar Islands", "Chandigarh", "Dadra and Nagar Haveli and Daman and Diu", "Delhi",
  "Jammu and Kashmir", "Ladakh", "Lakshadweep", "Puducherry",
];

async function ensureFulfilment(tenantId, branchId) {
  const registeredState = "Kerala";
  const checkoutTaxConfig = demoCheckoutTaxConfigBody({
    itemClassification: DEMO_TAX_CLASSIFICATION,
    registeredState,
    extraDestinationStates: INDIAN_STATES_AND_UTS.filter((s) => s !== registeredState),
  });
  checkoutTaxConfig.sellerLegalName = NAME;
  checkoutTaxConfig.deliveryAllPincodes = true;
  const now = new Date();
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
    schemeCheckoutEnabled: false,
    codEnabled: false,
    codPincodes: [],
    requireCourierTrackingForShipped: false,
    storePolicies: {
      version: 1,
      publishedAt: now,
      shippingPolicyText: "RUA ships insured custom gold and silver jewellery across India.",
      shippingPolicyApprovedAt: now,
      returnsPolicyText: "Custom pieces follow store policy; contact support before return.",
      returnsPolicyApprovedAt: now,
      cancellationPolicyText: "Cancel before dispatch when the order has not yet shipped.",
      cancellationPolicyApprovedAt: now,
      refundContactPolicyText: "Refund queries via the support number on your receipt.",
      refundContactPolicyApprovedAt: now,
    },
    checkoutTaxConfig,
  });
}

async function cloneTax(sourceTenantId, tenantId, ownerId) {
  const source = await EcommerceTaxSettings.findOne({ tenantId: sourceTenantId }).lean();
  if (!source) throw new Error(`${SOURCE_CODE} has no ecommerce tax settings.`);
  const row = JSON.parse(JSON.stringify(source));
  delete row._id;
  row._id = createId("etax");
  row.tenantId = tenantId;
  row.version = 1;
  row.updatedBy = ownerId;
  await EcommerceTaxSettings.create(row);
}

async function brandingOnly() {
  await connectDatabase();
  await ensureAssets();
  const tenant = await Tenant.findOne({ code: CODE });
  if (!tenant) throw new Error(`${CODE} not found — run full seed first.`);
  const owner = await User.findOne({
    tenantId: tenant._id,
    type: UserType.TENANT_USER,
    role: TenantRole.TENANT_OWNER,
  }).lean();
  if (!owner) throw new Error("Owner missing.");
  await attachLogo(tenant, owner._id);
  const n = await publishShopBanners(tenant._id, owner._id);
  console.log(`\n=== RUA branding refresh ===\nLogo + ${n} shop banners\n`);
  await disconnectDatabase();
}

async function main() {
  if (BRANDING_ONLY) {
    await brandingOnly();
    return;
  }
  await ensureAssets();
  await connectDatabase();
  await wipeTenant(CODE);

  const source = await Tenant.findOne({ code: SOURCE_CODE }).lean();
  if (!source) {
    throw new Error(`${SOURCE_CODE} not found — seed or import Wavoo catalog first.`);
  }

  const growthPlan =
    (await SubscriptionPlan.findOne({ tier: PlanTier.GROWTH, active: true }).lean())
    ?? (await SubscriptionPlan.findById("splan_growth").lean());

  const planFeaturesSnapshot = {
    ...DEFAULT_PLAN_FEATURES[PlanTier.GROWTH],
    ecommerce: true,
    ecommercePayments: true,
    digitalMetals: false,
    customerSelfEnrol: false,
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
    email: "store@ruajewellery.example",
    status: TenantStatus.ACTIVE,
    goLiveAt: new Date(),
    address: {
      line1: "RUA Atelier",
      city: "Kochi",
      state: "Kerala",
      pincode: "682001",
    },
    branding: {
      displayName: DISPLAY,
      primaryColor: "#03140C",
      accentColor: "#C9A227",
      splashBackgroundColor: "#03140C",
      splashTagline: TAGLINE,
    },
    settings: {
      requireKycForEnrolment: false,
      oneActiveSchemePerCustomer: false,
      customerAppMaintenance: false,
    },
    operations: {
      multiSchemePerCustomer: false,
      receiptPrefix: "RUA",
      customerSelfEnrolEnabled: false,
      customerSelfRegistrationEnabled: true,
      customerAppWriteEnabled: true,
      customerAppPaymentsEnabled: true,
      schemesEnabled: false,
      ecommerceEnabled: true,
      ecommercePaymentsRolloutEnabled: true,
      digitalMetalsEnabled: false,
      termsAndConditions: "RUA — custom gold & silver jewellery. Browse, order, and collect or delivery.",
    },
    featureFlags: {
      customerAppEnabled: true,
      customerSelfEnrol: false,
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
        schemePlans: 0,
        whatsappMessages: 2000,
      },
      planFeaturesSnapshot,
      featureOverrides: {
        ecommerce: true,
        ecommercePayments: true,
        digitalMetals: false,
      },
    },
  });

  await Branch.create({
    _id: branchId,
    tenantId,
    code: "MAIN",
    name: "RUA Showroom",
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
    name: "RUA Admin",
    mobile: ownerMobile,
    passwordHash,
    mustSetPassword: false,
    status: UserStatus.ACTIVE,
    permissions: ROLE_PERMISSIONS[TenantRole.TENANT_OWNER],
  });

  let integrationSource = null;
  for (const sourceCode of ["EVOLUXE", "WAVOO", "SAARK"]) {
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
  await attachLogo(tenant, ownerId);
  const bannerCount = await publishShopBanners(tenantId, ownerId);
  await ensureFulfilment(tenantId, branchId);
  await cloneTax(source._id, tenantId, ownerId);

  const catalog = await cloneEcommerceCatalog({
    sourceTenantId: source._id,
    targetTenantId: tenantId,
    ownerId,
    slugRewrite: { fromPrefix: "wavoo-", toPrefix: "rua-" },
    skuRewrite: { fromPrefix: "WAV-", toPrefix: "RUA-" },
  });

  console.log("\n=== RUA ready (ecommerce only) ===\n");
  console.log(`Tenant code:  ${CODE}`);
  console.log(`Portal login: ${ownerMobile} / ${OWNER_PASSWORD}`);
  console.log(`Customer app: /customer/rua/shop`);
  console.log(`Catalog:      ${catalog.products} products · ${catalog.categories} categories · ${catalog.images} images (from ${SOURCE_CODE})`);
  console.log(
    integrationSource
      ? `Integrations: PhonePe + OTP from ${integrationSource}`
      : "Integrations: configure in platform",
  );
  console.log(`Banners:      ${bannerCount} shop heroes`);
  console.log("Schemes:      off · advance booking: off\n");

  await disconnectDatabase();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch(async (err) => {
    console.error(err);
    await disconnectDatabase();
    process.exit(1);
  });
}