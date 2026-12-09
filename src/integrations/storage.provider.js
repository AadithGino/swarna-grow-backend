import fs from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { env } from "../config/env.js";
import { AppError } from "../lib/app-error.js";
import { logger } from "../config/logger.js";

const MOCK_ROOT = path.join(process.cwd(), ".mock-storage");

/** Optional folder prefix inside the bucket (e.g. jewellers/tenantId/...). */
export function prefixStorageObjectKey(relativeKey) {
  const prefix = String(env.S3_KEY_PREFIX ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (!prefix) return relativeKey;
  return `${prefix}/${relativeKey}`;
}

/** Stable HTTPS URL for objects when the bucket (or CDN base) is publicly readable. */
export function storagePublicObjectUrl(objectKey) {
  if (!objectKey) return null;
  const custom = String(env.S3_PUBLIC_BASE_URL ?? "").trim().replace(/\/$/, "");
  if (custom) return `${custom}/${objectKey}`;
  const bucket = String(env.S3_BUCKET ?? "").trim();
  if (!bucket) return null;
  const endpoint = String(env.S3_ENDPOINT ?? "").trim().replace(/\/$/, "");
  if (endpoint) return `${endpoint}/${bucket}/${objectKey}`;
  const region = String(env.S3_REGION ?? "ap-south-1").trim();
  return `https://${bucket}.s3.${region}.amazonaws.com/${encodeURI(objectKey)}`;
}

function assertLiveStorageConfigured() {
  if (env.PROVIDER_MODE === "mock") return;
  if (!String(env.S3_BUCKET ?? "").trim()) {
    throw new AppError("STORAGE_NOT_CONFIGURED", "Object storage is not configured (S3_BUCKET / AWS_S3_BUCKET).", 503);
  }
  if (!String(env.S3_ACCESS_KEY_ID ?? "").trim() || !String(env.S3_SECRET_ACCESS_KEY ?? "").trim()) {
    throw new AppError("STORAGE_NOT_CONFIGURED", "Object storage credentials are not configured.", 503);
  }
}

function resolveMockPath(objectKey) {
  const normalized = path.normalize(objectKey).replace(/^(\.\.(\/|\\|$))+/, "");
  if (!normalized || normalized.startsWith("..") || path.isAbsolute(normalized)) {
    throw new Error("Invalid object key");
  }
  const filePath = path.join(MOCK_ROOT, normalized);
  if (!filePath.startsWith(MOCK_ROOT)) throw new Error("Invalid object key");
  return { normalized, filePath };
}

const client = new S3Client({
  region: env.S3_REGION,
  endpoint: env.S3_ENDPOINT || undefined,
  forcePathStyle: Boolean(env.S3_ENDPOINT),
  credentials: env.S3_ACCESS_KEY_ID
    ? { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY }
    : undefined,
  // Avoid flexible checksum query params that force browser CORS preflights on presigned PUTs.
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
});
export const storageProvider = {
  async presignUpload({ objectKey, contentType }) {
    if (env.PROVIDER_MODE === "mock") return `http://localhost:${env.PORT}/mock-storage/${encodeURIComponent(objectKey)}`;
    assertLiveStorageConfigured();
    return getSignedUrl(
      client,
      new PutObjectCommand({ Bucket: env.S3_BUCKET, Key: objectKey, ContentType: contentType }),
      { expiresIn: 900 },
    );
  },
  /** Short-lived GET link. `fileName` makes browsers save it as a download with that name. */
  async presignDownload(objectKey, { fileName } = {}) {
    if (env.PROVIDER_MODE === "mock") return `http://localhost:${env.PORT}/mock-storage/${encodeURIComponent(objectKey)}`;
    assertLiveStorageConfigured();
    const disposition = fileName
      ? `attachment; filename="${String(fileName).replace(/["\\\r\n]/g, "")}"`
      : undefined;
    return getSignedUrl(
      client,
      new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: objectKey, ...(disposition ? { ResponseContentDisposition: disposition } : {}) }),
      { expiresIn: 900 },
    );
  },
  async uploadFile({ objectKey, body, contentType = "application/octet-stream", cacheControl }) {
    const payload = Buffer.isBuffer(body) ? body : Buffer.from(body ?? "");
    if (env.PROVIDER_MODE === "mock") {
      const { filePath } = resolveMockPath(objectKey);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, payload);
      return objectKey;
    }
    await client.send(new PutObjectCommand({
      Bucket: env.S3_BUCKET,
      Key: objectKey,
      Body: payload,
      ContentType: contentType,
      ...(cacheControl ? { CacheControl: cacheControl } : {}),
    }));
    return objectKey;
  },
  /** Streams a local file to storage (no full read into memory). */
  /**
   * Streams a local file to storage (no full read into memory). `tags` become S3 object tags
   * (used by lifecycle rules). If the IAM role may not tag objects, the upload is retried
   * without tags so the file is still stored; the app-side cleanup still applies.
   */
  async uploadFileFromPath({ objectKey, filePath, contentType = "application/octet-stream", tags = null }) {
    if (env.PROVIDER_MODE === "mock") {
      const { filePath: target } = resolveMockPath(objectKey);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(filePath, target);
      return objectKey;
    }
    const { size } = await fs.stat(filePath);
    const tagging = tags && Object.keys(tags).length ? new URLSearchParams(tags).toString() : null;
    const put = (withTags) => client.send(new PutObjectCommand({
      Bucket: env.S3_BUCKET,
      Key: objectKey,
      Body: createReadStream(filePath),
      ContentLength: size,
      ContentType: contentType,
      ...(withTags && tagging ? { Tagging: tagging } : {}),
    }));
    try {
      await put(true);
    } catch (error) {
      const denied = error?.name === "AccessDenied" || error?.$metadata?.httpStatusCode === 403;
      if (!tagging || !denied) throw error;
      logger.warn({ objectKey }, "S3 denied object tags (needs s3:PutObjectTagging); stored without tags");
      await put(false);
    }
    return objectKey;
  },
  /** Streams a stored object to a local file. */
  async downloadObjectToPath(objectKey, filePath) {
    if (env.PROVIDER_MODE === "mock") {
      const { filePath: source } = resolveMockPath(objectKey);
      await fs.copyFile(source, filePath);
      return filePath;
    }
    const response = await client.send(new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: objectKey }));
    await pipeline(response.Body, createWriteStream(filePath));
    return filePath;
  },
  async readObjectBody(objectKey) {
    if (env.PROVIDER_MODE === "mock") {
      const { filePath } = resolveMockPath(objectKey);
      return fs.readFile(filePath);
    }
    const response = await client.send(new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: objectKey }));
    return Buffer.from(await response.Body.transformToByteArray());
  },
  async deleteObject(objectKey) {
    if (env.PROVIDER_MODE === "mock") {
      const { filePath } = resolveMockPath(objectKey);
      await fs.unlink(filePath).catch(() => {});
      return;
    }
    await client.send(new DeleteObjectCommand({ Bucket: env.S3_BUCKET, Key: objectKey }));
  },
  async headObject(objectKey) {
    if (env.PROVIDER_MODE === "mock") {
      const { filePath } = resolveMockPath(objectKey);
      const stat = await fs.stat(filePath);
      return { contentLength: stat.size, contentType: null };
    }
    const response = await client.send(new HeadObjectCommand({ Bucket: env.S3_BUCKET, Key: objectKey }));
    return {
      contentLength: response.ContentLength ?? null,
      contentType: response.ContentType ?? null,
    };
  },
};
