/**
 * PEENIKAPARAMBAN JEWELLERY — ecommerce plus advance booking.
 * Clones Wavoo categories, products, inventory, and gold rates.
 * Product images reuse Wavoo S3 object keys (new Upload rows, same files).
 * PhonePe + Message Central are copied from EVOLUXE, same as the other jewellers.
 * Delivery accepts every 6-digit pincode. Cash on delivery is off.
 * Advance booking is 10% at the Kuttichira showroom, with the gold rate held for 7 days.
 *
 * Usage: node --env-file=.env scripts/seed-peenikaparamban.js
 * Login: tenant PEENIKAPARAMBAN · mobile printed at the end · password 2026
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
  PlanTier,
  TenantRole,
  TenantStatus,
  UploadPurpose,
  UploadStatus,
  UserStatus,
  UserType,
  EcommerceBookingAdvanceMode,
  EcommerceBookingPolicyScope,
  EcommerceBookingRateRule,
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
import {
  createPolicyDraft,
  publishPolicyVersion,
  setPolicyAssignment,
} from "../src/services/ecommerce-booking-policy.service.js";

const CODE = "PEENIKAPARAMBAN";
const NAME = "PEENIKAPARAMBAN JEWELLERY";
const SOURCE_CODE = "WAVOO";
const OWNER_PASSWORD = process.env.PEENIKA_OWNER_PASSWORD?.trim() || "2026";
const ASSETS = "/Users/aadithgino/.cursor/projects/Users-aadithgino-Developer-Swarna-Grow-swarnagrow-backend/assets";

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

const LOGO_PATH = `${ASSETS}/peenikaparamban-mark.png`;
const BANNER_FILES = [
  { file: `${ASSETS}/peenika-banner-hero.jpg`, title: "Peenikaparamban Jewellery", subtitle: "Kuttichira" },
  { file: `${ASSETS}/peenika-banner-gold.jpg`, title: "Gold", subtitle: "Peenikaparamban Jewellery" },
  { file: `${ASSETS}/peenika-banner-diamond.jpg`, title: "Diamond and silver", subtitle: "Peenikaparamban" },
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
  const start = Number(process.env.PEENIKA_OWNER_MOBILE?.trim() || "9744502020");
  for (let i = 0; i < 40; i += 1) {
    const mobile = String(start + i);
    const taken = await Tenant.findOne({
      code: { $ne: CODE },
      $or: [{ mobile }, { mobile: `+91${mobile}` }, { supportNumber: mobile }],
    }).select("_id").lean();
    if (!taken) return mobile;
  }
  throw new Error("No free owner mobile for PEENIKAPARAMBAN JEWELLERY.");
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
    receiptPrefix: "PK",
    customerSelfEnrolEnabled: false,
    customerSelfRegistrationEnabled: true,
    customerAppWriteEnabled: true,
    customerAppPaymentsEnabled: true,
    schemesEnabled: false,
    ecommerceEnabled: true,
    ecommercePaymentsRolloutEnabled: true,
    digitalMetalsEnabled: false,
    termsAndConditions: "Peenikaparamban Jewellery, Kuttichira — online store and advance booking.",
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
    primaryColor: "#0C6F7C",
    accentColor: "#F9CB04",
    splashBackgroundColor: "#13B3C3",
    splashTagline: "Gold, diamond and silver",
  };
  const address = {
    line1: "Kuttichira",
    city: "Kozhikode",
    state: "Kerala",
    pincode: "673001",
  };

  let tenant = await Tenant.findOne({ code: CODE });
  if (!tenant) {
    tenant = await Tenant.create({
      _id: createId("tenant"),
      code: CODE,
      name: NAME,
      displayName: NAME,
      mobile: `+91${ownerMobile}`,
      supportNumber: "9744502020",
      email: "store@peenikaparamban.example",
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
  tenant.supportNumber = "9744502020";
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
  const address = {
    line1: "Kuttichira",
    city: "Kozhikode",
    state: "Kerala",
    pincode: "673001",
  };
  if (!branch) {
    branch = await Branch.create({
      _id: createId("branch"),
      tenantId,
      code: "MAIN",
      name: "Kuttichira",
      address,
      isHeadOffice: true,
      active: true,
    });
    return branch;
  }
  branch.name = "Kuttichira";
  branch.address = address;
  branch.isHeadOffice = true;
  branch.active = true;
  await branch.save();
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
      name: "Peenikaparamban Admin",
      mobile,
      passwordHash,
      mustSetPassword: false,
      status: UserStatus.ACTIVE,
      permissions: ROLE_PERMISSIONS[TenantRole.TENANT_OWNER],
    });
    return owner;
  }
  owner.name = owner.name || "Peenikaparamban Admin";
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
  const [categories, products, inventory] = await Promise.all([
    EcommerceCategory.find({ tenantId: sourceTenantId }).lean(),
    EcommerceProduct.find({ tenantId: sourceTenantId }).lean(),
    EcommerceInventory.find({ tenantId: sourceTenantId }).lean(),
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
      "Peenikaparamban Jewellery ships insured jewellery to every Indian pincode. Tracking details are shared after the order is dispatched.",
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
  const registeredState = "Kerala";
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
  const filePath = LOGO_PATH;
  if (!fs.existsSync(filePath)) return false;
  const body = fs.readFileSync(filePath);
  const uploadId = createId("upload");
  const objectKey = prefixStorageObjectKey(
    `${tenant._id}/${UploadPurpose.TENANT_LOGO.toLowerCase()}/${uploadId}/peenikaparamban-mark.png`,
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
    fileName: "peenikaparamban-mark.png",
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

async function publishCampaignBanners(tenantId, ownerId) {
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
      fileName: `banner-${index + 1}.jpg`,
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
      displayOrder: index,
      status: EcommerceBannerStatus.PUBLISHED,
      destinationType: EcommerceBannerDestination.SHOP,
      version: 1,
    });
  }
  if (rows.length) await EcommerceBanner.insertMany(rows);
  return rows.length;
}

async function ensureBookingPolicy(tenantId, branchId, ownerId) {
  const terms = [
    "Pay 10% of the estimated price to book an ornament at Peenikaparamban Jewellery, Kuttichira.",
    "The gold rate is protected for 7 days. If the rate is lower on billing day, the lower rate is used.",
    "The balance is due within 7 days and the piece is collected from the Kuttichira showroom.",
    "Cancelling before billing returns the advance in full.",
  ].join(" ");
  const draft = await createPolicyDraft({
    tenantId,
    policyKey: "showroom",
    name: "Kuttichira advance booking",
    fields: {
      advance: {
        mode: EcommerceBookingAdvanceMode.PERCENT,
        percentBps: 1000,
        minPaise: 100_000,
      },
      rateRule: EcommerceBookingRateRule.LOWER_OF_BOOKED_AND_BILLING_DAY,
      rateProtectionHours: 168,
      advanceWindowMinutes: 60,
      balanceWindowHours: 168,
      eligiblePickupBranchIds: [branchId],
      shippingAllowed: false,
      reminderHoursBeforeDue: [24],
      cancellationFeeBps: 0,
      terms: { text: terms },
    },
  });
  const published = await publishPolicyVersion({
    tenantId,
    policyVersionId: draft._id,
    publishedBy: ownerId,
  });
  await setPolicyAssignment({
    tenantId,
    scopeType: EcommerceBookingPolicyScope.BRANCH,
    scopeId: branchId,
    bookingEnabled: true,
    policyVersionId: published._id,
    updatedBy: ownerId,
  });
  return published;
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

  const banners = await publishCampaignBanners(tenant._id, owner._id);
  const booking = await ensureBookingPolicy(tenant._id, branch._id, owner._id);

  console.log("\n=== PEENIKAPARAMBAN JEWELLERY ready ===\n");
  console.log(`Tenant code:  ${CODE}`);
  console.log(`Portal login: ${owner.mobile} / ${OWNER_PASSWORD}`);
  console.log(`Store phone:  9744502020`);
  console.log(`Customer app: /customer/${CODE.toLowerCase()}/shop`);
  console.log(
    `Catalog:      ${catalog.products} products, ${catalog.categories} categories, ${catalog.images} images reused, ${banners} banners, ${catalog.goldRates} gold rates`,
  );
  console.log(
    `Checkout:     every 6-digit pincode, delivery charge ₹${(checkout.deliveryChargePaise / 100).toFixed(2)}, COD off, place of supply ${checkout.registeredState}`,
  );
  console.log(`Booking:      10% advance at ${branch.name}, policy ${booking._id}, rate held 7 days`);
  console.log(`Integrations: PhonePe + OTP copied from ${integrationSource}`);
  console.log(`Sample pin:   110001 delivery charge ₹${(sample.fulfilmentChargePaise / 100).toFixed(2)}`);
  console.log(`Logo:         ${logoAttached ? "uploaded" : "not uploaded"}`);
  console.log("Schemes:      off (shop and advance booking)\n");

  await disconnectDatabase();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch(async (err) => {
    console.error(err);
    await disconnectDatabase();
    process.exit(1);
  });
}
