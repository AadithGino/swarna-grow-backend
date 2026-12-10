import path from "node:path";
import { EcommerceCategory, EcommerceProduct, Upload } from "../models/index.js";
import { isCustomerVisibleBannerUpload } from "../lib/ecommerce-banner-visibility.js";
import { EcommerceProductStatus, UploadPurpose, UploadStatus } from "../constants/enums.js";
import { isEcommerceOperational } from "../lib/ecommerce-access.js";
import { createId } from "../lib/ids.js";
import { AppError, errors } from "../lib/app-error.js";
import {
  prefixStorageObjectKey,
  storageProvider,
  storagePublicObjectUrl,
} from "../integrations/storage.provider.js";
import { env } from "../config/env.js";
import { malwareScanProvider } from "../integrations/malware-scan.provider.js";

const ECOMMERCE_IMAGE_RULE = Object.freeze({
  max: 2_000_000,
  types: ["image/png", "image/jpeg", "image/webp"],
});

const RULES = Object.freeze({
  TENANT_LOGO: ECOMMERCE_IMAGE_RULE,
  PUSH_BROADCAST_IMAGE: ECOMMERCE_IMAGE_RULE,
  ECOMMERCE_CATEGORY_IMAGE: ECOMMERCE_IMAGE_RULE,
  ECOMMERCE_PRODUCT_IMAGE: ECOMMERCE_IMAGE_RULE,
  ECOMMERCE_BANNER_IMAGE: ECOMMERCE_IMAGE_RULE,
  KYC_DOCUMENT: { max: 5_000_000, types: ["image/jpeg", "image/png", "application/pdf"] },
  GRIEVANCE_ATTACHMENT: { max: 5_000_000, types: ["image/jpeg", "image/png", "application/pdf"] },
});

const ATTACHABLE_STATUSES = new Set([UploadStatus.UPLOADED, UploadStatus.ATTACHED]);

/** Browser → S3 PUT needs bucket CORS; route file bytes through the API when using live storage. */
function browserUploadViaApi() {
  return env.PROVIDER_MODE !== "mock" && Boolean(String(env.S3_BUCKET ?? "").trim());
}

function uploadContentPutUrl(req, uploadId) {
  const base = String(env.PUBLIC_BASE_URL ?? "").replace(/\/$/, "");
  const mount = String(req.baseUrl ?? env.API_PREFIX).replace(/\/$/, "");
  return `${base}${mount}/uploads/${uploadId}/content`;
}

/** Synthetic tenant scope for Demo Builder logos uploaded by platform users (no live tenant yet). */
export const PLATFORM_DEMO_UPLOAD_TENANT_ID = "platform";

export function uploadViewPath(uploadId) {
  return `/uploads/${uploadId}`;
}

/** Direct S3 HTTPS only when objects are world-readable (bucket policy). Production media bucket is private — use presigned URLs via `/uploads/:id`. */
export function usePublicS3CatalogUrls() {
  return (
    env.PROVIDER_MODE !== "mock"
    && Boolean(String(env.S3_BUCKET ?? "").trim())
    && env.S3_PUBLIC_OBJECT_URLS === true
    && env.S3_CATALOG_PUBLIC_READ === true
  );
}

export function catalogMediaViewUrl(upload, uploadId) {
  if (usePublicS3CatalogUrls() && upload?.objectKey) {
    const url = storagePublicObjectUrl(upload.objectKey);
    if (url) return url;
  }
  return uploadViewPath(uploadId);
}

export async function uploadMapForIds(uploadIds) {
  const ids = [...new Set((uploadIds ?? []).filter(Boolean))];
  if (!ids.length) return new Map();
  const rows = await Upload.find({ _id: { $in: ids } }).select("_id objectKey status").lean();
  return new Map(rows.map((row) => [String(row._id), row]));
}

async function resolveUploadDownloadUrl(upload) {
  if (usePublicS3CatalogUrls() && upload.objectKey) {
    const downloadUrl = storagePublicObjectUrl(upload.objectKey);
    if (downloadUrl) return { downloadUrl, expiresInSeconds: null };
  }
  return {
    downloadUrl: await storageProvider.presignDownload(upload.objectKey),
    expiresInSeconds: 900,
  };
}

export async function presignUpload(req) {
  const rule = RULES[req.body.purpose];
  if (!rule?.types.includes(req.body.contentType) || req.body.sizeBytes > rule.max) {
    throw errors.validation([{ field: "file", message: "The file type or size is not allowed for this purpose." }]);
  }
  const id = createId("upload");
  const safeName = path.basename(req.body.fileName).replace(/[^a-zA-Z0-9._-]/g, "_");
  const objectKey = prefixStorageObjectKey(
    `${req.auth.tenantId}/${req.body.purpose.toLowerCase()}/${id}/${safeName}`,
  );
  const expiresAt = new Date(Date.now() + 15 * 60_000);
  const upload = await Upload.create({
    _id: id,
    tenantId: req.auth.tenantId,
    ownerId: req.auth.id,
    ...req.body,
    objectKey,
    expiresAt,
  });
  const uploadUrl = browserUploadViaApi()
    ? uploadContentPutUrl(req, id)
    : await storageProvider.presignUpload({ objectKey, contentType: upload.contentType });
  return {
    uploadId: id,
    uploadUrl,
    method: "PUT",
    headers: { "Content-Type": upload.contentType },
    expiresAt,
    completeUrl: `${req.baseUrl}/uploads/${id}/complete`,
  };
}

/**
 * Platform Demo Builder logos: platform users have no tenantId, so we park TENANT_LOGO uploads
 * under PLATFORM_DEMO_UPLOAD_TENANT_ID. Public download only checks purpose/status, so splash +
 * customer portal can still resolve these via /public/uploads/:id.
 */
export async function presignPlatformDemoLogo(req) {
  const purpose = UploadPurpose.TENANT_LOGO;
  const rule = RULES[purpose];
  const contentType = req.body.contentType;
  const sizeBytes = req.body.sizeBytes;
  if (!rule?.types.includes(contentType) || sizeBytes > rule.max) {
    throw errors.validation([{ field: "file", message: "The file type or size is not allowed for this purpose." }]);
  }
  const id = createId("upload");
  const safeName = path.basename(req.body.fileName).replace(/[^a-zA-Z0-9._-]/g, "_");
  const objectKey = prefixStorageObjectKey(
    `${PLATFORM_DEMO_UPLOAD_TENANT_ID}/${purpose.toLowerCase()}/${id}/${safeName}`,
  );
  const expiresAt = new Date(Date.now() + 15 * 60_000);
  await Upload.create({
    _id: id,
    tenantId: PLATFORM_DEMO_UPLOAD_TENANT_ID,
    ownerId: req.auth.id,
    purpose,
    fileName: req.body.fileName,
    contentType,
    sizeBytes,
    objectKey,
    expiresAt,
  });
  // Prefer a same-origin PUT target: browser→S3 is blocked when the bucket CORS does not
  // allow the frontend origin (localhost). The frontend still does a normal presign→PUT→complete.
  const uploadUrl = `${env.PUBLIC_BASE_URL}${env.API_PREFIX}/platform/demo/uploads/${id}/content`;
  return {
    uploadId: id,
    uploadUrl,
    method: "PUT",
    headers: { "Content-Type": contentType },
    expiresAt,
    completeUrl: `${req.baseUrl}/demo/uploads/${id}/complete`,
  };
}

export async function completePlatformDemoLogo(req) {
  const uploadId = req.params.uploadId ?? req.body.uploadId;
  const upload = await Upload.findOne({
    _id: uploadId,
    tenantId: PLATFORM_DEMO_UPLOAD_TENANT_ID,
    purpose: UploadPurpose.TENANT_LOGO,
  });
  if (!upload) throw errors.notFound("Upload");
  if (upload.ownerId !== req.auth.id) throw errors.forbidden("You can only complete your own uploads.");
  if (upload.status === UploadStatus.UPLOADED || upload.status === UploadStatus.ATTACHED) {
    return { uploadId: upload._id, status: upload.status, viewUrl: uploadViewPath(upload._id) };
  }
  if (upload.status === UploadStatus.EXPIRED) {
    throw errors.business("UPLOAD_EXPIRED", "This upload reservation has expired.", { uploadId: upload._id });
  }
  if (upload.expiresAt && upload.expiresAt < new Date()) {
    upload.status = UploadStatus.EXPIRED;
    await upload.save();
    throw errors.business("UPLOAD_EXPIRED", "This upload reservation has expired.", { uploadId: upload._id });
  }
  // Verify the object landed in storage; skip malware scan (not configured in local/dev).
  const head = await storageProvider.headObject(upload.objectKey);
  if (upload.sizeBytes != null && head.contentLength != null && head.contentLength !== upload.sizeBytes) {
    throw errors.business("UPLOAD_SIZE_MISMATCH", "The uploaded file size does not match what was declared.", {
      expectedBytes: upload.sizeBytes,
      actualBytes: head.contentLength,
    });
  }
  upload.status = UploadStatus.UPLOADED;
  await upload.save();
  return { uploadId: upload._id, status: upload.status, viewUrl: uploadViewPath(upload._id) };
}

async function putReservedUploadBytes(req, upload) {
  if (!upload) throw errors.notFound("Upload");
  if (upload.ownerId !== req.auth.id) throw errors.forbidden("You can only upload to your own reservation.");
  if (upload.status === UploadStatus.UPLOADED || upload.status === UploadStatus.ATTACHED) {
    return { uploadId: upload._id, status: upload.status, viewUrl: uploadViewPath(upload._id) };
  }
  if (upload.status === UploadStatus.EXPIRED || (upload.expiresAt && upload.expiresAt < new Date())) {
    upload.status = UploadStatus.EXPIRED;
    await upload.save();
    throw errors.business("UPLOAD_EXPIRED", "This upload reservation has expired.", { uploadId: upload._id });
  }
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body ?? "");
  if (!body.length) {
    throw errors.validation([{ field: "body", message: "Upload body is empty." }]);
  }
  if (upload.sizeBytes != null && body.length !== upload.sizeBytes) {
    throw errors.validation([{ field: "body", message: "Uploaded byte length does not match the declared size." }]);
  }
  const detectedType = sniffContentType(body);
  if (!detectedType || detectedType !== upload.contentType) {
    throw errors.validation([{ field: "body", message: "File signature does not match the declared content type." }]);
  }
  await storageProvider.uploadFile({
    objectKey: upload.objectKey,
    body,
    contentType: upload.contentType,
  });
  return { uploadId: upload._id, receivedBytes: body.length };
}

/** Tenant customer / staff / admin presign → PUT bytes here; API writes to S3 (no bucket CORS). */
export async function putUploadContent(req) {
  const uploadId = req.params.uploadId;
  const upload = await Upload.findOne({ _id: uploadId, tenantId: req.auth.tenantId });
  return putReservedUploadBytes(req, upload);
}

/** Demo Builder logos (platform tenant scope). */
export async function putPlatformDemoLogoContent(req) {
  const uploadId = req.params.uploadId;
  const upload = await Upload.findOne({
    _id: uploadId,
    tenantId: PLATFORM_DEMO_UPLOAD_TENANT_ID,
    purpose: UploadPurpose.TENANT_LOGO,
  });
  return putReservedUploadBytes(req, upload);
}

function sniffContentType(body) {
  if (body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (body[0] === 0xff && body[1] === 0xd8 && body[body.length - 2] === 0xff && body[body.length - 1] === 0xd9) return "image/jpeg";
  if (body.subarray(0, 4).toString("ascii") === "%PDF") return "application/pdf";
  if (body.subarray(0, 4).toString("ascii") === "RIFF" && body.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return null;
}

/** Server-side ingest for landing-page logos (no browser PUT). */
export async function ingestPlatformDemoLogoFromBuffer({ ownerId, buffer, contentType, fileName }) {
  const rule = RULES[UploadPurpose.TENANT_LOGO];
  const detected = sniffContentType(buffer) ?? contentType;
  const resolvedType = rule.types.includes(detected) ? detected : contentType;
  if (!rule.types.includes(resolvedType) || buffer.length > rule.max) {
    throw errors.validation([{ field: "logo", message: "Logo type or size is not allowed." }]);
  }
  const id = createId("upload");
  const safeName = path.basename(fileName || "logo.webp").replace(/[^a-zA-Z0-9._-]/g, "_");
  const objectKey = prefixStorageObjectKey(
    `${PLATFORM_DEMO_UPLOAD_TENANT_ID}/${UploadPurpose.TENANT_LOGO.toLowerCase()}/${id}/${safeName}`,
  );
  await Upload.create({
    _id: id,
    tenantId: PLATFORM_DEMO_UPLOAD_TENANT_ID,
    ownerId,
    purpose: UploadPurpose.TENANT_LOGO,
    fileName: safeName,
    contentType: resolvedType,
    sizeBytes: buffer.length,
    objectKey,
    status: UploadStatus.UPLOADED,
  });
  await storageProvider.uploadFile({
    objectKey,
    body: buffer,
    contentType: resolvedType,
  });
  return { uploadId: id, viewUrl: uploadViewPath(id) };
}

async function verifyStoredObject(upload) {
  let body;
  if (env.PROVIDER_MODE === "mock") {
    try {
      body = await storageProvider.readObjectBody(upload.objectKey);
    } catch {
      throw errors.business("UPLOAD_NOT_FOUND", "The uploaded file was not found in storage.", { uploadId: upload._id });
    }
  } else {
    const head = await storageProvider.headObject(upload.objectKey);
    if (upload.sizeBytes != null && head.contentLength != null && head.contentLength !== upload.sizeBytes) {
      throw errors.business("UPLOAD_SIZE_MISMATCH", "The uploaded file size does not match what was declared.", { expectedBytes: upload.sizeBytes, actualBytes: head.contentLength });
    }
    body = await storageProvider.readObjectBody(upload.objectKey);
  }
  if (upload.sizeBytes != null && body.length !== upload.sizeBytes) {
    throw errors.business(
      "UPLOAD_SIZE_MISMATCH",
      "The uploaded file size does not match what was declared.",
      { expectedBytes: upload.sizeBytes, actualBytes: body.length },
    );
  }
  const detectedType = sniffContentType(body);
  if (!detectedType || detectedType !== upload.contentType) {
    throw errors.business(
      "UPLOAD_TYPE_MISMATCH",
      "The uploaded file signature does not match what was declared.",
      { expectedType: upload.contentType, actualType: detectedType },
    );
  }
  const scan = await malwareScanProvider.assertClean({ body, fileName: upload.fileName, contentType: detectedType });
  upload.scannedAt = new Date();
  upload.scanProvider = scan.provider ?? "external";
}

export async function completeUpload(req) {
  const uploadId = req.params.uploadId ?? req.body.uploadId;
  const upload = await Upload.findOne({ _id: uploadId, tenantId: req.auth.tenantId });
  if (!upload) throw errors.notFound("Upload");
  if (upload.ownerId !== req.auth.id) throw errors.forbidden("You can only complete your own uploads.");
  if (upload.status === UploadStatus.UPLOADED || upload.status === UploadStatus.ATTACHED) {
    return { uploadId: upload._id, status: upload.status, viewUrl: uploadViewPath(upload._id) };
  }
  if (upload.status === UploadStatus.EXPIRED) {
    throw errors.business("UPLOAD_EXPIRED", "This upload reservation has expired.", { uploadId: upload._id });
  }
  if (upload.expiresAt && upload.expiresAt < new Date()) {
    upload.status = UploadStatus.EXPIRED;
    await upload.save();
    throw errors.business("UPLOAD_EXPIRED", "This upload reservation has expired.", { uploadId: upload._id });
  }
  await verifyStoredObject(upload);
  upload.status = UploadStatus.UPLOADED;
  await upload.save();
  return { uploadId: upload._id, status: upload.status, viewUrl: uploadViewPath(upload._id) };
}

async function isStorefrontVisibleCatalogUpload(upload, tenant) {
  if (upload.purpose === UploadPurpose.ECOMMERCE_BANNER_IMAGE) {
    return isCustomerVisibleBannerUpload(upload, tenant);
  }
  if (
    upload.purpose !== UploadPurpose.ECOMMERCE_CATEGORY_IMAGE
    && upload.purpose !== UploadPurpose.ECOMMERCE_PRODUCT_IMAGE
  ) {
    return false;
  }
  if (upload.status === UploadStatus.PENDING || upload.status === UploadStatus.EXPIRED) {
    return false;
  }
  if (upload.purpose === UploadPurpose.ECOMMERCE_CATEGORY_IMAGE) {
    const category = await EcommerceCategory.findOne({
      tenantId: upload.tenantId,
      imageUploadId: upload._id,
      active: true,
    }).lean();
    return Boolean(category);
  }
  const product = await EcommerceProduct.findOne({
    tenantId: upload.tenantId,
    status: EcommerceProductStatus.PUBLISHED,
    imageUploadIds: upload._id,
  }).lean();
  if (!product) return false;
  if (!product.categoryId) return true;
  const category = await EcommerceCategory.findOne({
    _id: product.categoryId,
    tenantId: upload.tenantId,
    active: true,
  }).lean();
  return Boolean(category);
}

/** A picture on a coin or bar the jeweller currently offers for redemption. */
async function isActiveCoinImage(upload) {
  if (upload.purpose !== UploadPurpose.ECOMMERCE_PRODUCT_IMAGE) return false;
  const { DigitalMetalRedemptionCatalogItem } = await import("../models/digital-metals.models.js");
  return Boolean(
    await DigitalMetalRedemptionCatalogItem.exists({
      tenantId: upload.tenantId,
      active: true,
      imageUploadIds: String(upload._id),
    }),
  );
}

async function canReadUpload(req, upload, { subjectId } = {}) {
  if (upload.ownerId === req.auth.id) return true;
  if (
    req.auth.type !== "CUSTOMER"
    && subjectId
    && upload.ownerId === subjectId
  ) {
    return true;
  }
  if (req.auth.type === "TENANT_USER" && upload.tenantId === req.auth.tenantId) return true;
  if (
    req.auth.type === "CUSTOMER"
    && upload.tenantId === req.auth.tenantId
    && ((await isStorefrontVisibleCatalogUpload(upload, req.tenant)) || (await isActiveCoinImage(upload)))
  ) {
    return true;
  }
  return false;
}

const ECOMMERCE_CATALOG_UPLOAD_PURPOSES = new Set([
  UploadPurpose.ECOMMERCE_BANNER_IMAGE,
  UploadPurpose.ECOMMERCE_CATEGORY_IMAGE,
  UploadPurpose.ECOMMERCE_PRODUCT_IMAGE,
]);

export async function assertEcommerceCatalogUploadDownload(req) {
  const upload = await Upload.findOne({ _id: req.params.uploadId, tenantId: req.auth.tenantId }).lean();
  if (!upload) throw errors.notFound("Upload");
  if (!ECOMMERCE_CATALOG_UPLOAD_PURPOSES.has(upload.purpose)) {
    throw errors.forbidden("This upload is not available on the ecommerce catalog endpoint.");
  }
  return upload;
}

export async function getUploadDownload(req) {
  const upload = await Upload.findOne({ _id: req.params.uploadId, tenantId: req.auth.tenantId }).lean();
  if (!upload) throw errors.notFound("Upload");
  const subjectId =
    req.auth.type === "CUSTOMER"
      ? undefined
      : (req.query.subjectId ?? req.params.customerId);
  if (req.auth.type === "CUSTOMER") {
    if (upload.purpose === UploadPurpose.ECOMMERCE_BANNER_IMAGE) {
      if (!(await isCustomerVisibleBannerUpload(upload, req.tenant, req.auth.id))) {
        throw errors.forbidden("This banner image is not available.");
      }
    } else if (!isEcommerceOperational(req.tenant)) {
      const catalogImage =
        upload.purpose === UploadPurpose.ECOMMERCE_CATEGORY_IMAGE
        || upload.purpose === UploadPurpose.ECOMMERCE_PRODUCT_IMAGE;
      if (catalogImage && !(await isActiveCoinImage(upload))) {
        throw errors.forbidden("Online store is not active.");
      }
    }
  }
  if (!(await canReadUpload(req, upload, { subjectId }))) throw errors.forbidden();
  if (upload.status === UploadStatus.PENDING) {
    throw errors.business("UPLOAD_NOT_READY", "This upload has not been completed yet.", { uploadId: upload._id });
  }
  if (upload.status === UploadStatus.EXPIRED) {
    throw errors.business("UPLOAD_EXPIRED", "This upload reservation has expired.", { uploadId: upload._id });
  }
  const { downloadUrl, expiresInSeconds } = await resolveUploadDownloadUrl(upload);
  return {
    uploadId: upload._id,
    downloadUrl,
    fileName: upload.fileName ?? null,
    contentType: upload.contentType ?? null,
    expiresInSeconds,
  };
}

/** HTTPS URL FCM can fetch at send time (short-lived presigned URL). */
export async function resolveFcmImageUrl(uploadId) {
  if (!uploadId) return null;
  const upload = await Upload.findById(uploadId).lean();
  if (!upload) return null;
  if (
    upload.purpose !== UploadPurpose.PUSH_BROADCAST_IMAGE
    && upload.purpose !== UploadPurpose.TENANT_LOGO
  ) {
    return null;
  }
  if (upload.status === UploadStatus.PENDING || upload.status === UploadStatus.EXPIRED) {
    return null;
  }
  return storageProvider.presignDownload(upload.objectKey);
}

export async function getPublicUploadDownload(uploadId) {
  const upload = await Upload.findById(uploadId).lean();
  if (
    !upload
    || (upload.purpose !== UploadPurpose.TENANT_LOGO
      && upload.purpose !== UploadPurpose.PUSH_BROADCAST_IMAGE)
  ) {
    throw errors.notFound("Upload");
  }
  if (upload.status === UploadStatus.PENDING || upload.status === UploadStatus.EXPIRED) {
    throw errors.notFound("Upload");
  }
  const downloadUrl = await storageProvider.presignDownload(upload.objectKey);
  return {
    uploadId: upload._id,
    downloadUrl,
    fileName: upload.fileName ?? null,
    contentType: upload.contentType ?? null,
    expiresInSeconds: 900,
  };
}

function assertAttachableOwner(req, upload, subjectId) {
  if (upload.ownerId === req.auth.id) return;
  if (subjectId && upload.ownerId === subjectId) return;
  throw new AppError(
    "UPLOAD_OWNER_MISMATCH",
    "This upload cannot be attached by the current user.",
    403,
    { uploadId: upload._id },
  );
}

export async function assertRetainedTenantUpload({
  req,
  uploadId,
  purpose,
  entityType,
  entityId,
  session,
}) {
  const upload = await Upload.findOne({ _id: uploadId, tenantId: req.auth.tenantId }).session(session);
  if (!upload) throw errors.notFound("Upload");
  if (upload.purpose !== purpose) {
    throw new AppError(
      "UPLOAD_PURPOSE_MISMATCH",
      "This upload cannot be used for the requested attachment.",
      422,
      { uploadId: upload._id, expectedPurpose: purpose, actualPurpose: upload.purpose },
    );
  }
  if (!ATTACHABLE_STATUSES.has(upload.status)) {
    throw new AppError(
      "UPLOAD_NOT_READY",
      "This upload has not been completed yet.",
      422,
      { uploadId: upload._id, status: upload.status },
    );
  }
  if (
    upload.status === UploadStatus.ATTACHED
    && (upload.attachedEntityType !== entityType || upload.attachedEntityId !== entityId)
  ) {
    throw new AppError("UPLOAD_ALREADY_ATTACHED", "This upload is already bound to another record.", 409, {
      uploadId: upload._id,
    });
  }
  return upload;
}

export async function validateUploadReferences({
  req,
  uploadIds = [],
  purpose,
  session,
  subjectId,
  entityType,
  entityId,
}) {
  const ids = [...new Set(uploadIds.filter(Boolean))];
  if (!ids.length) return [];
  const uploads = await Upload.find({ _id: { $in: ids }, tenantId: req.auth.tenantId }).session(session);
  if (uploads.length !== ids.length) throw errors.notFound("Upload");
  for (const upload of uploads) {
    if (upload.purpose !== purpose) {
      throw new AppError(
        "UPLOAD_PURPOSE_MISMATCH",
        "This upload cannot be used for the requested attachment.",
        422,
        { uploadId: upload._id, expectedPurpose: purpose, actualPurpose: upload.purpose },
      );
    }
    if (
      upload.status === UploadStatus.ATTACHED
      && upload.attachedEntityType === entityType
      && upload.attachedEntityId === entityId
    ) {
      continue;
    }
    if (!ATTACHABLE_STATUSES.has(upload.status)) {
      throw new AppError(
        "UPLOAD_NOT_READY",
        "This upload has not been completed yet.",
        422,
        { uploadId: upload._id, status: upload.status },
      );
    }
    assertAttachableOwner(req, upload, subjectId);
    if (upload.status === UploadStatus.ATTACHED && (upload.attachedEntityType !== entityType || upload.attachedEntityId !== entityId)) {
      throw new AppError("UPLOAD_ALREADY_ATTACHED", "This upload is already bound to another record.", 409, { uploadId: upload._id });
    }
  }
  await Upload.updateMany(
    { _id: { $in: ids }, tenantId: req.auth.tenantId, status: UploadStatus.UPLOADED },
    { $set: { status: UploadStatus.ATTACHED, attachedEntityType: entityType, attachedEntityId: entityId } },
    { session },
  );
  return uploads;
}

export async function validateKycUploadReferences(req, body, session) {
  const uploadIds = [body.frontUploadId, body.backUploadId].filter(Boolean);
  if (!uploadIds.length) return [];
  return validateUploadReferences({
    req,
    uploadIds,
    purpose: UploadPurpose.KYC_DOCUMENT,
    session,
    subjectId: req.params.customerId,
    entityType: "CUSTOMER_KYC",
    entityId: req.params.customerId,
  });
}

export async function validateGrievanceUploadReferences(req, uploadIds, session, grievanceId) {
  if (!uploadIds?.length) return [];
  return validateUploadReferences({
    req,
    uploadIds,
    purpose: UploadPurpose.GRIEVANCE_ATTACHMENT,
    session,
    subjectId: req.auth.type === "CUSTOMER" ? req.auth.id : undefined,
    entityType: "GRIEVANCE",
    entityId: grievanceId ?? req.params.grievanceId,
  });
}
