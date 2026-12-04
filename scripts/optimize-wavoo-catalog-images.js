/**
 * Replace Wavoo ecommerce catalog images with 1600px WebP copies.
 *
 *   node --env-file=.env scripts/optimize-wavoo-catalog-images.js
 */
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { UploadPurpose } from "../src/constants/enums.js";
import { storageProvider } from "../src/integrations/storage.provider.js";
import { Tenant, Upload } from "../src/models/index.js";
import { WAVOO_TENANT_CODE } from "./seed-wavoo-jewellers.js";
import {
  CATALOG_IMAGE_CACHE_CONTROL,
  catalogWebpFileName,
  optimizeCatalogImageBuffer,
  replaceObjectKeyFileName,
} from "./lib/optimize-catalog-image.js";

const PURPOSES = [
  UploadPurpose.ECOMMERCE_PRODUCT_IMAGE,
  UploadPurpose.ECOMMERCE_CATEGORY_IMAGE,
  UploadPurpose.ECOMMERCE_BANNER_IMAGE,
];

function alreadyOptimized(upload) {
  return upload.contentType === "image/webp"
    && String(upload.fileName ?? "").toLowerCase().endsWith(".webp")
    && (upload.sizeBytes ?? 0) > 0
    && upload.sizeBytes <= 450_000;
}

async function mapPool(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => run()));
  return results;
}

async function optimizeOne(upload) {
  if (alreadyOptimized(upload)) {
    return { id: upload._id, status: "skipped", before: upload.sizeBytes, after: upload.sizeBytes };
  }
  const original = await storageProvider.readObjectBody(upload.objectKey);
  const optimized = await optimizeCatalogImageBuffer(original);
  if (optimized.buffer.length >= original.length) {
    return { id: upload._id, status: "kept-original", before: original.length, after: original.length, file: upload.fileName };
  }
  const fileName = catalogWebpFileName(upload.fileName);
  const objectKey = replaceObjectKeyFileName(upload.objectKey, fileName);
  await storageProvider.uploadFile({
    objectKey,
    body: optimized.buffer,
    contentType: optimized.contentType,
    cacheControl: CATALOG_IMAGE_CACHE_CONTROL,
  });
  await Upload.updateOne(
    { _id: upload._id },
    { $set: { fileName, contentType: optimized.contentType, sizeBytes: optimized.buffer.length, objectKey } },
  );
  if (objectKey !== upload.objectKey) {
    await storageProvider.deleteObject(upload.objectKey);
  }
  return {
    id: upload._id,
    status: "optimized",
    before: original.length,
    after: optimized.buffer.length,
    file: fileName,
  };
}

async function main() {
  await connectDatabase();
  const tenant = await Tenant.findOne({ code: WAVOO_TENANT_CODE }).select("_id code").lean();
  if (!tenant) throw new Error(`Tenant ${WAVOO_TENANT_CODE} not found`);

  const uploads = await Upload.find({
    tenantId: tenant._id,
    purpose: { $in: PURPOSES },
    objectKey: { $exists: true, $ne: "" },
  }).select("_id fileName contentType sizeBytes objectKey purpose").lean();

  console.log(`Optimizing ${uploads.length} ${WAVOO_TENANT_CODE} catalog image(s)…`);
  const results = await mapPool(uploads, 4, async (upload) => {
    try {
      const result = await optimizeOne(upload);
      if (result.status === "optimized") {
        console.log(`${upload.fileName}  ${(result.before / 1024).toFixed(0)} KB → ${(result.after / 1024).toFixed(0)} KB`);
      }
      return result;
    } catch (error) {
      console.error(`FAILED ${upload._id} ${upload.fileName}: ${error.message}`);
      return { id: upload._id, status: "failed", error: error.message };
    }
  });

  const optimized = results.filter((row) => row.status === "optimized");
  const before = optimized.reduce((sum, row) => sum + row.before, 0);
  const after = optimized.reduce((sum, row) => sum + row.after, 0);
  console.log(JSON.stringify({
    total: uploads.length,
    optimized: optimized.length,
    skipped: results.filter((row) => row.status === "skipped").length,
    keptOriginal: results.filter((row) => row.status === "kept-original").length,
    failed: results.filter((row) => row.status === "failed").length,
    beforeBytes: before,
    afterBytes: after,
  }));
  await disconnectDatabase();
}

main().catch(async (error) => {
  console.error(error);
  try { await disconnectDatabase(); } catch { /* already closed */ }
  process.exit(1);
});
