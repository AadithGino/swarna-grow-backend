import fs from "node:fs/promises";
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
  async presignDownload(objectKey) {
    if (env.PROVIDER_MODE === "mock") return `http://localhost:${env.PORT}/mock-storage/${encodeURIComponent(objectKey)}`;
    assertLiveStorageConfigured();
    return getSignedUrl(client, new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: objectKey }), { expiresIn: 900 });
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
