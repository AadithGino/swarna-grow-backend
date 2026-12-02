/**
 * SPRING GOLD AND DIAMONDS — ecommerce only.
 * Clones Wavoo categories, products, inventory, banners, and gold rates.
 * Product images reuse Wavoo S3 object keys (new Upload rows, same files).
 * PhonePe + Message Central are copied from EVOLUXE, same as the other jewellers.
 * Delivery accepts every 6-digit pincode. Cash on delivery is off.
 *
 * Usage: npm run seed:spring-gold
 * Login: tenant SPRINGGOLD · mobile printed at the end · password 2026
 */
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import argon2 from "argon2";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import {
  BillingCycle,
  EcommerceBannerDestination,
  EcommerceBannerPlacement,
  EcommerceBannerStatus,
  EcommerceFulfilmentMode,
  EcommerceProductStatus,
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
import { deriveEcommerceCheckoutCapability } from "../src/lib/ecommerce-checkout-capability.js";
import {
  assertFulfilmentSelection,
  mapFulfilmentSettings,
} from "../src/lib/ecommerce-fulfilment.js";
import { createId } from "../src/lib/ids.js";
import { prefixStorageObjectKey, storageProvider } from "../src/integrations/storage.provider.js";
import {
  Branch,
  EcommerceBanner,
  EcommerceCategory,
  EcommerceFulfilmentSettings,
  EcommerceGoldRate,
  EcommerceInventory,
  EcommerceProduct,
  EcommerceTaxSettings,
  SchemePlan,
  SubscriptionPlan,
  Tenant,
  Upload,
  User,
} from "../src/models/index.js";
import { demoCheckoutTaxConfigBody } from "./lib/ecommerce-demo-checkout.js";
import { copyTenantIntegrationSecrets } from "./lib/copy-tenant-integration-secrets.js";

const CODE = "SPRINGGOLD";
const NAME = "SPRING GOLD AND DIAMONDS";
const SOURCE_CODE = "WAVOO";
const OWNER_PASSWORD = process.env.SPRING_OWNER_PASSWORD?.trim() || "2026";

const INDIAN_STATES_AND_UTS = [
  "Andhra Pradesh",
  "Arunachal Pradesh",
  "Assam",
  "Bihar",
  "Chhattisgarh",
  "Goa",
  "Gujarat",
  "Haryana",
  "Himachal Pradesh",
  "Jharkhand",
  "Karnataka",
  "Kerala",
  "Madhya Pradesh",
  "Maharashtra",
  "Manipur",
  "Meghalaya",
  "Mizoram",
  "Nagaland",
  "Odisha",
  "Punjab",
  "Rajasthan",
  "Sikkim",
  "Tamil Nadu",
  "Telangana",
  "Tripura",
  "Uttar Pradesh",
  "Uttarakhand",
  "West Bengal",
  "Andaman and Nicobar Islands",
  "Chandigarh",
  "Dadra and Nagar Haveli and Daman and Diu",
  "Delhi",
  "Jammu and Kashmir",
  "Ladakh",
  "Lakshadweep",
  "Puducherry",
];

const LOGO_CANDIDATES = [
  "/Users/aadithgino/.cursor/projects/Users-aadithgino-Developer-Swarna-Grow-swarnagrow-backend/assets/image-591692fb-f56b-4c71-a82d-2715ecd43402.png",
];

function fresh(doc, id, tenantId) {
  const row = JSON.parse(JSON.stringify(doc));
  delete row._id;
  delete row.__v;
  delete row.createdAt;
  delete row.updatedAt;
  row._id = id;
  row.tenantId = tenantId;
  row.version = 1;
  return row;
}

async function pickOwnerMobile(existingTenantId) {
  if (existingTenantId) {
    const owner = await User.findOne({
      tenantId: existingTenantId,
      type: UserType.TENANT_USER,
      role: TenantRole.TENANT_OWNER,
    }).lean();
    if (owner?.mobile) return String(owner.mobile).replace(/\D/g, "").slice(-10);
  }
  const start = Number(process.env.SPRING_OWNER_MOBILE?.trim() || "9847099001");
  for (let i = 0; i < 40; i += 1) {
    const mobile = String(start + i);
    const taken = await Tenant.findOne({
      code: { $ne: CODE },
      $or: [{ mobile }, { mobile: `+91${mobile}` }, { supportNumber: mobile }],
    }).select("_id").lean();
    if (!taken) return mobile;
  }
  throw new Error("No free owner mobile for SPRING GOLD AND DIAMONDS.");
}

async function ensureTenant(ownerMobile) {
  const growthPlan =
    (await SubscriptionPlan.findOne({ tier: PlanTier.GROWTH, active: true }).lean())
    ?? (await SubscriptionPlan.findById("splan_growth").lean());
  const planFeaturesSnapshot = {
    ...DEFAULT_PLAN_FEATURES[PlanTier.GROWTH],
    ecommerce: true,
    ecommercePayments: true,
    digitalMetals: false,
    customerSelfEnrol: false,
  };
  const operations = {
    multiSchemePerCustomer: false,
    receiptPrefix: "SG",
    customerSelfEnrolEnabled: false,
    customerSelfRegistrationEnabled: true,
    customerAppWriteEnabled: true,
    customerAppPaymentsEnabled: true,
    schemesEnabled: false,
    ecommerceEnabled: true,
    ecommercePaymentsRolloutEnabled: true,
    digitalMetalsEnabled: false,
    termsAndConditions: "Spring Gold and Diamonds — online jewellery store.",
  };
  const featureFlags = {
    customerAppEnabled: true,
    customerSelfEnrol: false,
    staffAppEnabled: true,
    onlinePayments: true,
    flexibleScheme: false,
    goldWeightScheme: false,
    passbookImageOnPayment: false,
  };
  const branding = {
    displayName: NAME,
    primaryColor: "#111111",
    accentColor: "#D4AF37",
    splashBackgroundColor: "#0A0A0A",
    splashTagline: "Gold and diamonds",
  };
  const address = {
    line1: "Spring Gold and Diamonds",
    city: "Chennai",
    state: "Tamil Nadu",
    pincode: "600001",
  };

  let tenant = await Tenant.findOne({ code: CODE });
  if (!tenant) {
    tenant = await Tenant.create({
      _id: createId("tenant"),
      code: CODE,
      name: NAME,
      displayName: NAME,
      mobile: `+91${ownerMobile}`,
      supportNumber: ownerMobile,
      email: "store@springgoldanddiamonds.example",
      status: TenantStatus.ACTIVE,
      goLiveAt: new Date(),
      address,
      branding,
      settings: {
        requireKycForEnrolment: false,
        oneActiveSchemePerCustomer: false,
        customerAppMaintenance: false,
      },
      operations,
      featureFlags,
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
    return tenant;
  }

  tenant.name = NAME;
  tenant.displayName = NAME;
  tenant.status = TenantStatus.ACTIVE;
  tenant.address = { ...(tenant.address?.toObject?.() ?? tenant.address ?? {}), ...address };
  tenant.branding = { ...(tenant.branding?.toObject?.() ?? tenant.branding ?? {}), ...branding };
  tenant.operations = { ...(tenant.operations?.toObject?.() ?? tenant.operations ?? {}), ...operations };
  tenant.featureFlags = { ...(tenant.featureFlags?.toObject?.() ?? tenant.featureFlags ?? {}), ...featureFlags };
  tenant.subscription = tenant.subscription ?? {};
  tenant.subscription.status = "ACTIVE";
  tenant.subscription.tier = tenant.subscription.tier ?? PlanTier.GROWTH;
  tenant.subscription.planFeaturesSnapshot = {
    ...(tenant.subscription.planFeaturesSnapshot?.toObject?.()
      ?? tenant.subscription.planFeaturesSnapshot
      ?? {}),
    ...planFeaturesSnapshot,
  };
  tenant.subscription.featureOverrides = {
    ...(tenant.subscription.featureOverrides?.toObject?.()
      ?? tenant.subscription.featureOverrides
      ?? {}),
    ecommerce: true,
    ecommercePayments: true,
    digitalMetals: false,
  };
  tenant.markModified("address");
  tenant.markModified("branding");
  tenant.markModified("operations");
  tenant.markModified("featureFlags");
  tenant.markModified("subscription");
  tenant.version = Number(tenant.version ?? 0) + 1;
  await tenant.save();
  return tenant;
}

async function ensureBranch(tenantId) {
  let branch = await Branch.findOne({ tenantId, code: "MAIN" });
  if (!branch) {
    branch = await Branch.create({
      _id: createId("branch"),
      tenantId,
      code: "MAIN",
      name: "Spring Gold and Diamonds",
      address: {
        line1: "Showroom",
        city: "Chennai",
        state: "Tamil Nadu",
        pincode: "600001",
      },
      isHeadOffice: true,
      active: true,
    });
  }
  return branch;
}

async function ensureOwner(tenantId, branchId, mobile) {
  let owner = await User.findOne({
    tenantId,
    type: UserType.TENANT_USER,
    role: TenantRole.TENANT_OWNER,
  });
  const passwordHash = await argon2.hash(OWNER_PASSWORD, {
    type: argon2.argon2id,
    memoryCost: 19_456,
    timeCost: 2,
    parallelism: 1,
  });
  if (!owner) {
    owner = await User.create({
      _id: createId("user"),
      type: UserType.TENANT_USER,
      tenantId,
      branchId,
      role: TenantRole.TENANT_OWNER,
      name: "Spring Gold Admin",
      mobile,
      passwordHash,
      mustSetPassword: false,
      status: UserStatus.ACTIVE,
      permissions: ROLE_PERMISSIONS[TenantRole.TENANT_OWNER],
    });
    return owner;
  }
  owner.name = owner.name || "Spring Gold Admin";
  owner.status = UserStatus.ACTIVE;
  owner.mustSetPassword = false;
  owner.permissions = ROLE_PERMISSIONS[TenantRole.TENANT_OWNER];
  owner.passwordHash = passwordHash;
  await owner.save();
  return owner;
}

async function clearCatalog(tenantId) {
  await EcommerceInventory.deleteMany({ tenantId });
  await EcommerceProduct.deleteMany({ tenantId });
  await EcommerceCategory.deleteMany({ tenantId });
  await EcommerceBanner.deleteMany({ tenantId });
  await EcommerceGoldRate.collection.deleteMany({ tenantId });
  await EcommerceTaxSettings.deleteMany({ tenantId });
  await EcommerceFulfilmentSettings.deleteMany({ tenantId });
  await SchemePlan.deleteMany({ tenantId });
  await Upload.deleteMany({
    tenantId,
    purpose: {
      $in: [
        UploadPurpose.ECOMMERCE_PRODUCT_IMAGE,
        UploadPurpose.ECOMMERCE_CATEGORY_IMAGE,
        UploadPurpose.ECOMMERCE_BANNER_IMAGE,
        UploadPurpose.TENANT_LOGO,
      ],
    },
  });
}

function remapUpload(id, uploadMap) {
  if (!id) return undefined;
  return uploadMap.get(id) ?? undefined;
}

async function cloneCatalog(sourceTenantId, tenantId, ownerId) {
  const [categories, products, inventory, banners] = await Promise.all([
    EcommerceCategory.find({ tenantId: sourceTenantId }).lean(),
    EcommerceProduct.find({ tenantId: sourceTenantId }).lean(),
    EcommerceInventory.find({ tenantId: sourceTenantId }).lean(),
    EcommerceBanner.find({ tenantId: sourceTenantId }).lean(),
  ]);
  if (!products.length) {
    throw new Error(`${SOURCE_CODE} has no ecommerce products to clone.`);
  }

  const uploadIds = new Set();
  for (const category of categories) {
    if (category.imageUploadId) uploadIds.add(category.imageUploadId);
  }
  for (const product of products) {
    for (const id of product.imageUploadIds ?? []) uploadIds.add(id);
  }
  for (const banner of banners) {
    if (banner.imageUploadId) uploadIds.add(banner.imageUploadId);
  }

  const sourceUploads = uploadIds.size
    ? await Upload.find({ _id: { $in: [...uploadIds] }, tenantId: sourceTenantId }).lean()
    : [];
  const uploadMap = new Map();
  const uploadRows = [];
  for (const upload of sourceUploads) {
    if (!upload.objectKey) continue;
    const id = createId("upload");
    uploadMap.set(upload._id, id);
    const status = upload.status === UploadStatus.PENDING
      ? UploadStatus.UPLOADED
      : (upload.status ?? UploadStatus.UPLOADED);
    uploadRows.push({
      _id: id,
      tenantId,
      ownerId,
      purpose: upload.purpose,
      fileName: upload.fileName,
      contentType: upload.contentType,
      sizeBytes: upload.sizeBytes,
      objectKey: upload.objectKey,
      status: status === UploadStatus.EXPIRED ? UploadStatus.UPLOADED : status,
      attachedEntityType: upload.attachedEntityType,
      expiresAt: new Date(Date.now() + 365 * 86_400_000),
    });
  }
  if (uploadRows.length) await Upload.insertMany(uploadRows, { ordered: true });

  const categoryMap = new Map();
  const categoryRows = categories.map((category) => {
    const id = createId("ecat");
    categoryMap.set(category._id, id);
    const row = fresh(category, id, tenantId);
    row.imageUploadId = remapUpload(category.imageUploadId, uploadMap);
    return row;
  });
  if (categoryRows.length) await EcommerceCategory.insertMany(categoryRows);

  const productMap = new Map();
  const productRows = products.map((product) => {
    const id = createId("eprd");
    productMap.set(product._id, id);
    const row = fresh(product, id, tenantId);
    row.categoryId = categoryMap.get(product.categoryId) ?? undefined;
    row.imageUploadIds = (product.imageUploadIds ?? [])
      .map((imageId) => uploadMap.get(imageId))
      .filter(Boolean);
    return row;
  });
  if (productRows.length) await EcommerceProduct.insertMany(productRows);

  const inventoryRows = inventory
    .filter((row) => productMap.has(row.productId))
    .map((row) => {
      const copy = fresh(row, createId("einv"), tenantId);
      copy.productId = productMap.get(row.productId);
      return copy;
    });
  if (inventoryRows.length) await EcommerceInventory.insertMany(inventoryRows);

  const bannerRows = banners.map((banner) => {
    const row = fresh(banner, createId("ebnr"), tenantId);
    row.imageUploadId = remapUpload(banner.imageUploadId, uploadMap);
    row.targetCategoryId = categoryMap.get(banner.targetCategoryId) ?? undefined;
    row.targetProductId = productMap.get(banner.targetProductId) ?? undefined;
    return row;
  });
  if (bannerRows.length) await EcommerceBanner.insertMany(bannerRows);

  const rates = await EcommerceGoldRate.find({ tenantId: sourceTenantId })
    .sort({ effectiveAt: -1, createdAt: -1 })
    .lean();
  const seenPurity = new Set();
  const rateRows = [];
  for (const rate of rates) {
    if (seenPurity.has(rate.purity)) continue;
    seenPurity.add(rate.purity);
    const row = fresh(rate, createId("egrt"), tenantId);
    row.enteredBy = ownerId;
    rateRows.push(row);
  }
  if (rateRows.length) await EcommerceGoldRate.insertMany(rateRows);

  return {
    categories: categoryRows.length,
    products: productRows.length,
    inventory: inventoryRows.length,
    banners: bannerRows.length,
    images: uploadRows.length,
    goldRates: rateRows.length,
  };
}

async function cloneTaxSettings(sourceTenantId, tenantId, ownerId) {
  const source = await EcommerceTaxSettings.findOne({ tenantId: sourceTenantId }).lean();
  if (!source) {
    throw new Error(`${SOURCE_CODE} has no ecommerce tax settings to clone.`);
  }
  const row = fresh(source, createId("etax"), tenantId);
  row.updatedBy = ownerId;
  await EcommerceTaxSettings.create(row);
  return row;
}

function storePolicies() {
  const now = new Date();
  return {
    version: 1,
    publishedAt: now,
    shippingPolicyText:
      "Spring Gold and Diamonds ships insured jewellery to every Indian pincode. Tracking details are shared after the order is dispatched.",
    shippingPolicyApprovedAt: now,
    returnsPolicyText:
      "Returns are accepted when the piece is unused, in its original packing, and requested within the published return window. Made-to-order pieces may be excluded.",
    returnsPolicyApprovedAt: now,
    cancellationPolicyText:
      "An order can be cancelled before it is shipped. After dispatch, cancellation follows the returns policy and any courier charges already incurred.",
    cancellationPolicyApprovedAt: now,
    refundContactPolicyText:
      "Refund questions go to the store support number on the order receipt. Online payments are refunded to the original payment method.",
    refundContactPolicyApprovedAt: now,
    returnEligibilityDays: 7,
    returnExcludedCategoryIds: [],
  };
}

async function configureCheckout({ tenantId, branchId, taxSettings, sourceFulfilment }) {
  const classification = String(taxSettings.defaultClassification ?? "").trim();
  if (!classification) {
    throw new Error(`${SOURCE_CODE} tax settings have no default classification.`);
  }
  const registeredState = String(
    sourceFulfilment?.checkoutTaxConfig?.registeredState
    || sourceFulfilment?.checkoutTaxConfig?.defaultPlaceOfSupplyState
    || "Tamil Nadu",
  ).trim();
  const checkoutTaxConfig = demoCheckoutTaxConfigBody({
    itemClassification: classification,
    registeredState,
    extraDestinationStates: INDIAN_STATES_AND_UTS.filter((state) => state !== registeredState),
  });
  checkoutTaxConfig.sellerLegalName = NAME;
  checkoutTaxConfig.deliveryAllPincodes = true;
  const sourceCharge = sourceFulfilment?.deliveryChargePaise;
  const deliveryChargePaise = Number.isInteger(sourceCharge) && sourceCharge >= 0 ? sourceCharge : 0;

  await EcommerceFulfilmentSettings.create({
    _id: createId("eful"),
    tenantId,
    pickupEnabled: true,
    pickupBranchIds: [branchId],
    deliveryEnabled: true,
    deliveryChargePaise,
    serviceablePincodes: [],
    maxCartLines: 50,
    maxQuantityPerLine: 99,
    schemeCheckoutEnabled: false,
    codEnabled: false,
    codPincodes: [],
    requireCourierTrackingForShipped: false,
    storePolicies: storePolicies(),
    checkoutTaxConfig,
  });
  return { deliveryChargePaise, registeredState };
}

async function attachLogo(tenant, ownerId) {
  const filePath = LOGO_CANDIDATES.find((candidate) => fs.existsSync(candidate));
  if (!filePath) return false;
  const body = fs.readFileSync(filePath);
  const uploadId = createId("upload");
  const objectKey = prefixStorageObjectKey(
    `${tenant._id}/${UploadPurpose.TENANT_LOGO.toLowerCase()}/${uploadId}/spring-gold-logo.png`,
  );
  await storageProvider.uploadFile({
    objectKey,
    body,
    contentType: "image/png",
  });
  await Upload.create({
    _id: uploadId,
    tenantId: tenant._id,
    ownerId,
    purpose: UploadPurpose.TENANT_LOGO,
    fileName: "spring-gold-logo.png",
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

async function ensureImageBanners(tenantId) {
  const categories = await EcommerceCategory.find({ tenantId, active: { $ne: false } })
    .sort({ displayOrder: 1, name: 1 })
    .lean();
  const products = await EcommerceProduct.find({
    tenantId,
    status: EcommerceProductStatus.PUBLISHED,
  }).lean();
  await EcommerceBanner.deleteMany({ tenantId });
  const rows = [];
  categories.forEach((category, index) => {
    const product = products.find(
      (row) => row.categoryId === category._id && (row.imageUploadIds ?? []).length,
    ) ?? products.find((row) => (row.imageUploadIds ?? []).length);
    const imageUploadId = product?.imageUploadIds?.[0] ?? category.imageUploadId;
    if (!imageUploadId) return;
    rows.push({
      _id: createId("ebnr"),
      tenantId,
      title: category.name,
      subtitle: "Shop the collection",
      imageUploadId,
      placement: EcommerceBannerPlacement.BOTH,
      displayOrder: index,
      status: EcommerceBannerStatus.PUBLISHED,
      destinationType: EcommerceBannerDestination.CATEGORY,
      targetCategoryId: category._id,
      version: 1,
    });
  });
  if (!rows.length) return 0;
  await EcommerceBanner.insertMany(rows);
  return rows.length;
}

async function applyStorefrontTheme() {
  const tenant = await Tenant.findOne({ code: CODE });
  if (!tenant) throw new Error(`${CODE} was not found.`);
  tenant.branding = {
    ...(tenant.branding?.toObject?.() ?? tenant.branding ?? {}),
    displayName: NAME,
    primaryColor: "#111111",
    accentColor: "#D4AF37",
    splashBackgroundColor: "#0A0A0A",
    splashTagline: "Gold and diamonds",
  };
  tenant.markModified("branding");
  tenant.version = Number(tenant.version ?? 0) + 1;
  await tenant.save();
  const banners = await ensureImageBanners(tenant._id);
  console.log(`Storefront theme applied. Image banners: ${banners}`);
}

async function main() {
  await connectDatabase();
  const source = await Tenant.findOne({ code: SOURCE_CODE }).lean();
  if (!source) throw new Error(`${SOURCE_CODE} was not found. Import Wavoo before cloning it.`);

  const existing = await Tenant.findOne({ code: CODE }).select("_id").lean();
  const ownerMobile = await pickOwnerMobile(existing?._id);
  const tenant = await ensureTenant(ownerMobile);
  const branch = await ensureBranch(tenant._id);
  const owner = await ensureOwner(tenant._id, branch._id, ownerMobile);

  let integrationSource = "EVOLUXE";
  try {
    await copyTenantIntegrationSecrets({
      sourceCode: "EVOLUXE",
      targetCode: CODE,
      preserveTargetEcommerce: true,
    });
  } catch (err) {
    integrationSource = SOURCE_CODE;
    console.warn(`EVOLUXE integrations unavailable (${err.message}). Copying from ${SOURCE_CODE}.`);
    await copyTenantIntegrationSecrets({
      sourceCode: SOURCE_CODE,
      targetCode: CODE,
      preserveTargetEcommerce: true,
    });
  }

  const refreshed = await Tenant.findById(tenant._id);
  refreshed.operations.schemesEnabled = false;
  refreshed.operations.ecommerceEnabled = true;
  refreshed.operations.ecommercePaymentsRolloutEnabled = true;
  refreshed.operations.digitalMetalsEnabled = false;
  refreshed.operations.customerAppPaymentsEnabled = true;
  refreshed.operations.customerAppWriteEnabled = true;
  refreshed.operations.customerSelfRegistrationEnabled = true;
  refreshed.markModified("operations");
  refreshed.version = Number(refreshed.version ?? 0) + 1;
  await refreshed.save();

  await clearCatalog(tenant._id);
  const catalog = await cloneCatalog(source._id, tenant._id, owner._id);
  const taxSettings = await cloneTaxSettings(source._id, tenant._id, owner._id);
  const sourceFulfilment = await EcommerceFulfilmentSettings.findOne({ tenantId: source._id }).lean();
  const checkout = await configureCheckout({
    tenantId: tenant._id,
    branchId: branch._id,
    taxSettings,
    sourceFulfilment,
  });

  let logoAttached = false;
  try {
    logoAttached = await attachLogo(refreshed, owner._id);
  } catch (err) {
    console.warn(`Logo upload skipped: ${err.message}`);
  }

  const liveTenant = await Tenant.findById(tenant._id).select("+integrationSecrets");
  const fulfilment = await EcommerceFulfilmentSettings.findOne({ tenantId: tenant._id }).lean();
  const capability = deriveEcommerceCheckoutCapability({
    taxSettings,
    fulfilmentSettingsRow: fulfilment,
    tenant: liveTenant,
  });
  const sample = assertFulfilmentSelection(mapFulfilmentSettings(fulfilment), {
    mode: EcommerceFulfilmentMode.DELIVERY,
    pincode: "110001",
  });

  const blockerCodes = (capability.blockers ?? []).map((b) => b.code);
  if (!capability.paymentAllowed || blockerCodes.length) {
    throw new Error(`Checkout is not ready: ${blockerCodes.join(", ") || "payment not allowed"}`);
  }

  const banners = await ensureImageBanners(tenant._id);

  console.log("\n=== SPRING GOLD AND DIAMONDS ready ===\n");
  console.log(`Tenant code:  ${CODE}`);
  console.log(`Portal login: ${owner.mobile} / ${OWNER_PASSWORD}`);
  console.log(`Customer app: /customer/${CODE.toLowerCase()}/shop`);
  console.log(
    `Catalog:      ${catalog.products} products, ${catalog.categories} categories, ${catalog.images} images reused, ${banners} banners, ${catalog.goldRates} gold rates`,
  );
  console.log(
    `Checkout:     every 6-digit pincode, delivery charge ₹${(checkout.deliveryChargePaise / 100).toFixed(2)}, COD off, place of supply ${checkout.registeredState}`,
  );
  console.log(`Integrations: PhonePe + OTP copied from ${integrationSource}`);
  console.log(`Sample pin:   110001 delivery charge ₹${(sample.fulfilmentChargePaise / 100).toFixed(2)}`);
  console.log(`Logo:         ${logoAttached ? "uploaded" : "not uploaded"}`);
  console.log("Schemes:      off (shop only)\n");

  await disconnectDatabase();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const run = process.argv.includes("--storefront-only")
    ? async () => {
        await connectDatabase();
        await applyStorefrontTheme();
        await disconnectDatabase();
      }
    : main;
  run().catch(async (err) => {
    console.error(err);
    await disconnectDatabase();
    process.exit(1);
  });
}
