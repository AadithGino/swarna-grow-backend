import path from "node:path";
import sharp from "sharp";

/** Long-lived catalog bytes. Presigned URLs still rotate; this helps repeat hits of the same URL. */
export const CATALOG_IMAGE_CACHE_CONTROL = "public, max-age=2592000";

const MAX_EDGE = 1600;

/**
 * Resize catalog photos and encode as WebP. Jewelry shots are stored as large PNGs;
 * a 1600px WebP keeps the alpha and is typically ~20–30× smaller.
 */
export async function optimizeCatalogImageBuffer(buffer) {
  const input = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? "");
  const out = await sharp(input, { failOn: "none", animated: false })
    .rotate()
    .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: "inside", withoutEnlargement: true })
    .webp({ quality: 80, alphaQuality: 90, effort: 4 })
    .toBuffer();
  return { buffer: out, contentType: "image/webp", ext: ".webp" };
}

export function catalogWebpFileName(fileName) {
  const base = path.parse(String(fileName || "image")).name.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/_+/g, "_");
  return `${base || "image"}.webp`;
}

export function replaceObjectKeyFileName(objectKey, fileName) {
  const folder = String(objectKey ?? "").replace(/\/[^/]*$/, "");
  return `${folder}/${fileName}`;
}
