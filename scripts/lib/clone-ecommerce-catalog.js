/**
 * Clone ecommerce categories, products, inventory, gold rates, and image Upload rows
 * from a source tenant (reuses source S3 objectKey — same bytes, no re-upload).
 */
import { EcommerceStockPolicy, UploadStatus, UploadPurpose } from "../../src/constants/enums.js";
import { DEMO_ECOMMERCE_QUANTITY_ON_HAND } from "./ecommerce-demo-stock.js";
import { createId } from "../../src/lib/ids.js";
import {
  EcommerceCategory,
  EcommerceGoldRate,
  EcommerceInventory,
  EcommerceProduct,
  Upload,
} from "../../src/models/index.js";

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

function remapUpload(id, uploadMap) {
  if (!id) return undefined;
  return uploadMap.get(id) ?? undefined;
}

/**
 * @param {{
 *   sourceTenantId: string,
 *   targetTenantId: string,
 *   ownerId: string,
 *   slugRewrite?: { fromPrefix: string, toPrefix: string },
 *   skuRewrite?: { fromPrefix: string, toPrefix: string },
 *   inventoryQuantityOnHand?: number | null,
 * }} opts
 */
export async function cloneEcommerceCatalog(opts) {
  const {
    sourceTenantId,
    targetTenantId,
    ownerId,
    slugRewrite,
    skuRewrite,
    inventoryQuantityOnHand = DEMO_ECOMMERCE_QUANTITY_ON_HAND,
  } = opts;

  const [categories, products, inventory] = await Promise.all([
    EcommerceCategory.find({ tenantId: sourceTenantId }).lean(),
    EcommerceProduct.find({ tenantId: sourceTenantId }).lean(),
    EcommerceInventory.find({ tenantId: sourceTenantId }).lean(),
  ]);
  if (!products.length) {
    throw new Error("Source tenant has no ecommerce products to clone.");
  }

  const uploadIds = new Set();
  for (const category of categories) {
    if (category.imageUploadId) uploadIds.add(category.imageUploadId);
  }
  for (const product of products) {
    for (const id of product.imageUploadIds ?? []) uploadIds.add(id);
  }

  const sourceUploads = uploadIds.size
    ? await Upload.find({
        _id: { $in: [...uploadIds] },
        tenantId: sourceTenantId,
        purpose: {
          $in: [UploadPurpose.ECOMMERCE_PRODUCT_IMAGE, UploadPurpose.ECOMMERCE_CATEGORY_IMAGE],
        },
      }).lean()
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
      tenantId: targetTenantId,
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
    const row = fresh(category, id, targetTenantId);
    row.imageUploadId = remapUpload(category.imageUploadId, uploadMap);
    return row;
  });
  if (categoryRows.length) await EcommerceCategory.insertMany(categoryRows);

  const productMap = new Map();
  const productRows = products.map((product) => {
    const id = createId("eprd");
    productMap.set(product._id, id);
    const row = fresh(product, id, targetTenantId);
    row.categoryId = categoryMap.get(product.categoryId) ?? undefined;
    row.imageUploadIds = (product.imageUploadIds ?? [])
      .map((imageId) => uploadMap.get(imageId))
      .filter(Boolean);
    if (slugRewrite && row.slug?.startsWith(slugRewrite.fromPrefix)) {
      row.slug = slugRewrite.toPrefix + row.slug.slice(slugRewrite.fromPrefix.length);
    }
    if (skuRewrite && row.sku?.startsWith(skuRewrite.fromPrefix)) {
      row.sku = skuRewrite.toPrefix + row.sku.slice(skuRewrite.fromPrefix.length);
    }
    return row;
  });
  if (productRows.length) await EcommerceProduct.insertMany(productRows);

  const inventoryRows = inventory
    .filter((row) => productMap.has(row.productId))
    .map((row) => {
      const copy = fresh(row, createId("einv"), targetTenantId);
      copy.productId = productMap.get(row.productId);
      if (
        inventoryQuantityOnHand != null
        && (copy.stockPolicy ?? EcommerceStockPolicy.MADE_TO_ORDER) === EcommerceStockPolicy.QUANTITY_TRACKED
      ) {
        copy.quantityOnHand = inventoryQuantityOnHand;
      }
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
    const row = fresh(rate, createId("egrt"), targetTenantId);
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

export async function wipeEcommerceCatalogOnly(tenantId) {
  await EcommerceInventory.deleteMany({ tenantId });
  await EcommerceProduct.deleteMany({ tenantId });
  await EcommerceCategory.deleteMany({ tenantId });
  await EcommerceGoldRate.collection.deleteMany({ tenantId });
  await Upload.deleteMany({
    tenantId,
    purpose: {
      $in: [UploadPurpose.ECOMMERCE_PRODUCT_IMAGE, UploadPurpose.ECOMMERCE_CATEGORY_IMAGE],
    },
  });
}