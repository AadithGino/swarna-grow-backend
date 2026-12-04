/**
 * Normalize Almas Gold branding files in the Cursor assets folder.
 *
 * Hero art is created with the same image-generation workflow as SAARK
 * (GenerateImage + optional reference artwork). This script only resizes
 * to app-safe dimensions — it does not build SVG banners.
 *
 * Expected inputs in assets/
 *   almas-mark.jpg (or almas-mark.png)
 *   almas-banner-brand.jpg
 *   almas-banner-cash.jpg
 *   almas-banner-locations.jpg
 *
 * Usage: npm run generate:almas-branding
 */
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";

const OUT_DIR =
  "/Users/aadithgino/.cursor/projects/Users-aadithgino-Developer-Swarna-Grow-swarnagrow-backend/assets";
const BLACK = { r: 10, g: 10, b: 10 };

async function main() {
  const markJpg = path.join(OUT_DIR, "almas-mark.jpg");
  const markPng = path.join(OUT_DIR, "almas-mark.png");
  const markSrc = fs.existsSync(markPng) ? markPng : fs.existsSync(markJpg) ? markJpg : null;
  if (!markSrc) {
    throw new Error("Missing almas-mark.jpg — generate with GenerateImage first (see scripts/seed-almas-gold.js).");
  }

  await sharp(markSrc)
    .resize(512, 512, { fit: "contain", background: BLACK })
    .png()
    .toFile(markPng);

  for (const name of ["almas-banner-brand", "almas-banner-cash", "almas-banner-locations"]) {
    const file = path.join(OUT_DIR, `${name}.jpg`);
    if (!fs.existsSync(file)) {
      console.warn(`Skip missing ${name}.jpg`);
      continue;
    }
    const tmp = `${file}.tmp.jpg`;
    await sharp(file)
      .resize(1280, 720, { fit: "cover", position: "centre" })
      .jpeg({ quality: 92 })
      .toFile(tmp);
    fs.renameSync(tmp, file);
  }

  console.log(`Almas assets normalized in ${OUT_DIR}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});