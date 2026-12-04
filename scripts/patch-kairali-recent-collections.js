/**
 * KAIRALI — ensure shop catalog + stagger "new" collections (today, last month).
 * Shop sort "newest" uses product updatedAt.
 *
 *   npm run patch:kairali-recent-collections
 */
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dayjs from "dayjs";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import {
  EcommercePriceMode,
  EcommerceProductStatus,
  EcommerceStockPolicy,
  TenantRole,
  UploadPurpose,
  UploadStatus,
  UserStatus,
} from "../src/constants/enums.js";
import { prefixStorageObjectKey, storageProvider } from "../src/integrations/storage.provider.js";
import { createId } from "../src/lib/ids.js";
import { attachSubscriptionCatalogPlan } from "../src/lib/subscription-plan-for-tenant.js";
import {
  EcommerceCategory,
  EcommerceInventory,
  EcommerceProduct,
  Tenant,
  Upload,
  User,
} from "../src/models/index.js";
import * as ecommerce from "../src/services/ecommerce.service.js";
import {
  DEMO_TAX_CLASSIFICATION,
  ensureDemoDisplayTaxSettings,
} from "./lib/ecommerce-demo-tax.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ASSET_DIR = path.join(__dirname, "assets/kairali-jewellery");
const TENANT_CODE = "KAIRALI";
const SLUG_PREFIX = "kairali-jewel-";
const LEGACY_TAG = "kairali-jewellery-collage-v1";
const RECENT_TAG = "kairali-recent-collections-v1";

const NEW_ARRIVALS = {
  key: "new-arrivals",
  slug: `${SLUG_PREFIX}new-arrivals`,
  name: "New arrivals",
  displayOrder: 5,
  imageFile: "09-leaf-earrings.jpg",
};

/** Drops in the last ~5 weeks — two land "today" (Dec 2 2025). */
const RECENT_PRODUCTS = [
  {
    key: "dec-peacock-choker",
    file: "01-peacock-choker.jpg",
    categoryKey: "necklaces",
    name: "December collection · Peacock bridal choker",
    sku: "KJR-DEC-PEACOCK",
    basePricePaise: 1_89_500_00,
    featured: true,
    daysAgo: 0,
    description: "Limited December bridal choker from the new temple edit.",
  },
  {
    key: "dec-mesh-choker",
    file: "03-mesh-choker.jpg",
    categoryKey: "necklaces",
    name: "New today · Mesh weave choker",
    sku: "KJR-DEC-MESH",
    basePricePaise: 99_900_00,
    featured: true,
    daysAgo: 0,
    description: "Fresh mesh choker drop — part of this week's collection.",
  },
  {
    key: "nov-temple-bangles",
    file: "08-temple-bangles.jpg",
    categoryKey: "bangles",
    name: "November collection · Temple bangle pair",
    sku: "KJR-NOV-TEMPLE",
    basePricePaise: 1_08_500_00,
    featured: true,
    daysAgo: 12,
    description: "November temple bangles from the festive capsule.",
  },
  {
    key: "nov-manga-mala",
    file: "02-manga-mala.jpg",
    categoryKey: "necklaces",
    name: "November collection · Manga mala",
    sku: "KJR-NOV-MANGA",
    basePricePaise: 1_45_000_00,
    featured: false,
    daysAgo: 21,
    description: "Layered manga mala added mid-November.",
  },
  {
    key: "oct-leaf-earrings",
    file: "09-leaf-earrings.jpg",
    categoryKey: "earrings",
    name: "October collection · Leaf earrings",
    sku: "KJR-OCT-LEAF",
    basePricePaise: 39_500_00,
    featured: false,
    daysAgo: 32,
    description: "October statement leaf studs — still in the new arrivals rail.",
  },
];

function daysAgoDate(days) {
  return dayjs().subtract(days, "day").startOf("day").add(10, "hour").toDate();
}

async function buildAdminReq(tenantLean, actorUserId) {
  const withCatalog = await attachSubscriptionCatalogPlan(tenantLean);
  return {
    auth: { tenantId: tenantLean._id, id: actorUserId },
    tenant: withCatalog,
    body: {},
    query: {},
    params: {},
    headers: { "user-agent": "patch-kairali-recent-collections" },
    ip: "127.0.0.1",
  };
}

async function createUploadFromFile({
  tenantId,
  ownerId,
  filePath,
  fileName,
  purpose = UploadPurpose.ECOMMERCE_PRODUCT_IMAGE,
  attachedEntityType = "ECOMMERCE_PRODUCT",
}) {
  const buf = fs.readFileSync(filePath);
  const uploadId = createId("upload");
  const objectKey = prefixStorageObjectKey(
    `${tenantId}/${purpose.toLowerCase()}/${uploadId}/${fileName}.jpg`,
  );
  await storageProvider.uploadFile({ objectKey, body: buf, contentType: "image/jpeg" });
  await Upload.create({
    _id: uploadId,
    tenantId,
    ownerId,
    purpose,
    fileName: `${fileName}.jpg`,
    contentType: "image/jpeg",
    sizeBytes: buf.length,
    objectKey,
    status: UploadStatus.UPLOADED,
    attachedEntityType,
    expiresAt: new Date(Date.now() + 365 * 86_400_000),
  });
  return uploadId;
}

async function categoryIdByKey(tenantId, categoryKey) {
  const slug = `${SLUG_PREFIX}${categoryKey}`;
  const row = await EcommerceCategory.findOne({ tenantId, slug, active: true }).lean();
  return row?._id ?? null;
}

async function upsertRecentProduct(req, spec, categoryId, imageUploadId, taxClassification, stamp) {
  const slug = `${SLUG_PREFIX}${spec.key}`;
  const description = `${spec.description}\n\n[${RECENT_TAG}]`;
  const pricingBody = {
    name: spec.name,
    slug,
    sku: spec.sku,
    description,
    categoryId,
    featured: spec.featured,
    priceMode: EcommercePriceMode.FIXED,
    fixedPricing: { basePricePaise: spec.basePricePaise },
    taxClassification,
    imageUploadIds: [imageUploadId],
  };

  let productId;
  const existing = await EcommerceProduct.findOne({ tenantId: req.auth.tenantId, slug });
  if (existing) {
    await ecommerce.patchProduct({
      ...req,
      params: { productId: existing._id },
      body: { expectedVersion: existing.version ?? 1, ...pricingBody },
    });
    productId = existing._id;
  } else {
    const created = await ecommerce.createProduct({ ...req, body: pricingBody });
    productId = created.id;
  }

  const fresh = await EcommerceProduct.findById(productId);
  if (fresh.status !== EcommerceProductStatus.PUBLISHED) {
    await ecommerce.patchProduct({
      ...req,
      params: { productId },
      body: { expectedVersion: fresh.version ?? 1, status: EcommerceProductStatus.PUBLISHED },
    });
  }

  await EcommerceProduct.updateOne(
    { _id: productId },
    { $set: { createdAt: stamp, updatedAt: stamp } },
  );

  await EcommerceInventory.findOneAndUpdate(
    { tenantId: req.auth.tenantId, productId },
    {
      $set: { stockPolicy: EcommerceStockPolicy.MADE_TO_ORDER, quantityOnHand: null },
      $setOnInsert: { _id: createId("einv"), tenantId: req.auth.tenantId, productId, version: 1 },
    },
    { upsert: true },
  );

  return { slug, stamp };
}

async function main() {
  await connectDatabase();

  const tenant = await Tenant.findOne({ code: TENANT_CODE });
  if (!tenant) throw new Error("KAIRALI not found — run npm run seed:demo first.");

  const productCount = await EcommerceProduct.countDocuments({ tenantId: tenant._id });
  if (productCount === 0) {
    console.log("No shop products yet — running seed-kairali-jewellery-collage.js …");
    execSync("node --env-file=.env scripts/seed-kairali-jewellery-collage.js", {
      cwd: path.join(__dirname, ".."),
      stdio: "inherit",
    });
  }

  await Tenant.updateOne(
    { _id: tenant._id },
    { $set: { "operations.ecommerceEnabled": true, "operations.schemesEnabled": true } },
  );

  const owner = await User.findOne({
    tenantId: tenant._id,
    role: TenantRole.TENANT_OWNER,
    status: UserStatus.ACTIVE,
  }).lean();
  if (!owner) throw new Error("KAIRALI owner missing");

  const req = await buildAdminReq(tenant.toObject(), owner._id);
  const taxClassification =
    (await ensureDemoDisplayTaxSettings(req, false, { tax: null })) ?? DEMO_TAX_CLASSIFICATION;

  const legacyStamp = daysAgoDate(95);
  const legacyResult = await EcommerceProduct.updateMany(
    {
      tenantId: tenant._id,
      $and: [
        { description: { $regex: LEGACY_TAG } },
        { description: { $not: { $regex: RECENT_TAG } } },
      ],
    },
    { $set: { updatedAt: legacyStamp, createdAt: legacyStamp } },
  );

  const naImage = await createUploadFromFile({
    tenantId: tenant._id,
    ownerId: owner._id,
    filePath: path.join(ASSET_DIR, NEW_ARRIVALS.imageFile),
    fileName: "kairali-new-arrivals",
    purpose: UploadPurpose.ECOMMERCE_CATEGORY_IMAGE,
    attachedEntityType: "ECOMMERCE_CATEGORY",
  });
  const naExisting = await EcommerceCategory.findOne({ tenantId: tenant._id, slug: NEW_ARRIVALS.slug });
  if (naExisting) {
    naExisting.name = NEW_ARRIVALS.name;
    naExisting.displayOrder = NEW_ARRIVALS.displayOrder;
    naExisting.active = true;
    naExisting.imageUploadId = naImage;
    naExisting.version = (naExisting.version ?? 0) + 1;
    await naExisting.save();
  } else {
    await ecommerce.createCategory({
      ...req,
      body: {
        name: NEW_ARRIVALS.name,
        slug: NEW_ARRIVALS.slug,
        description: `Latest Kairali drops. [${RECENT_TAG}]`,
        displayOrder: NEW_ARRIVALS.displayOrder,
        active: true,
        imageUploadId: naImage,
      },
    });
  }

  const newArrivalsId = (await EcommerceCategory.findOne({ tenantId: tenant._id, slug: NEW_ARRIVALS.slug }))._id;

  const created = [];
  for (const spec of RECENT_PRODUCTS) {
    const filePath = path.join(ASSET_DIR, spec.file);
    if (!fs.existsSync(filePath)) throw new Error(`Missing ${filePath}`);
    const imageUploadId = await createUploadFromFile({
      tenantId: tenant._id,
      ownerId: owner._id,
      filePath,
      fileName: spec.key,
    });
    let categoryId = await categoryIdByKey(tenant._id, spec.categoryKey);
    if (!categoryId) categoryId = newArrivalsId;
    const stamp = daysAgoDate(spec.daysAgo);
    created.push(await upsertRecentProduct(req, spec, categoryId, imageUploadId, taxClassification, stamp));
  }

  console.log("\n=== KAIRALI recent collections ===\n");
  console.log(`Legacy catalogue backdated: ${legacyResult?.modifiedCount ?? "(see updateMany)"}`);
  for (const row of created) {
    console.log(`  · ${row.slug} — ${row.stamp.toISOString().slice(0, 10)}`);
  }
  console.log(`\nCustomer shop: /customer/kairali/shop (sort: newest)\n`);

  await disconnectDatabase();
}

main().catch(async (err) => {
  console.error(err);
  await disconnectDatabase();
  process.exit(1);
});