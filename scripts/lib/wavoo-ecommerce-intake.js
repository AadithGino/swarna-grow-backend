import fs from "node:fs";
import path from "node:path";
import ExcelJS from "exceljs";
import {
  EcommerceGoldPurity,
  EcommerceMakingChargeMode,
  EcommercePriceMode,
  EcommerceProductStatus,
  EcommerceStockPolicy,
  TenantRole,
  UploadPurpose,
  UploadStatus,
  UserStatus,
} from "../../src/constants/enums.js";
import { prefixStorageObjectKey, storageProvider } from "../../src/integrations/storage.provider.js";
import {
  CATALOG_IMAGE_CACHE_CONTROL,
  catalogWebpFileName,
  optimizeCatalogImageBuffer,
} from "./optimize-catalog-image.js";
import { attachSubscriptionCatalogPlan } from "../../src/lib/subscription-plan-for-tenant.js";
import { normalizeEcommerceSlug } from "../../src/lib/ecommerce-slug.js";
import { createId } from "../../src/lib/ids.js";
import {
  EcommerceCategory,
  EcommerceGoldRate,
  EcommerceInventory,
  EcommerceProduct,
  GoldRate,
  Tenant,
  Upload,
  User,
} from "../../src/models/index.js";
import * as ecommerce from "../../src/services/ecommerce.service.js";
import {
  DEMO_TAX_CLASSIFICATION,
  ensureDemoDisplayTaxSettings,
} from "./ecommerce-demo-tax.js";
import { ensureDemoCheckoutTaxConfig } from "./ecommerce-demo-checkout.js";

const CATEGORY_FOLDER = {
  ring: "Ring",
  rings: "Ring",
  earring: "Earing",
  earrings: "Earing",
  bangles: "Bangles",
  bangle: "Bangles",
  bracelet: "Bracelet",
  bracelets: "Bracelet",
};

const CATEGORY_ORDER = { ring: 10, earrings: 20, bangles: 30, bracelet: 40 };

function headerMap(sheet) {
  const map = {};
  sheet.getRow(1).eachCell((cell, col) => {
    const key = String(cell.value ?? "").trim();
    if (key) map[key] = col;
  });
  return map;
}

function cell(row, map, key) {
  const col = map[key];
  if (!col) return null;
  return row.getCell(col).value;
}

function isSampleRow(name, sku) {
  const n = String(name ?? "").toLowerCase();
  const s = String(sku ?? "").toUpperCase();
  return n.includes("sample") || s === "NCK-PEACOCK-001";
}

function yesNo(value, fallback = false) {
  const v = String(value ?? "").trim().toUpperCase();
  if (v === "YES") return true;
  if (v === "NO") return false;
  return fallback;
}

function schemePolicy(value) {
  const v = String(value ?? "").trim().toUpperCase();
  if (v === "YES") return "ALLOW";
  if (v === "NO") return "DISALLOW";
  return "INHERIT";
}

function normToken(value) {
  return String(value ?? "").replace(/\s+/g, "").toLowerCase();
}

function parsePurity(raw) {
  const s = String(raw ?? "").toUpperCase();
  if (s.includes("22")) return EcommerceGoldPurity["22K"];
  if (s.includes("18")) return EcommerceGoldPurity["18K"];
  if (s.includes("24")) return EcommerceGoldPurity["24K"];
  if (s.includes("91.6") || s.includes("916")) return EcommerceGoldPurity["22K"];
  if (s.includes("75")) return EcommerceGoldPurity["18K"];
  return EcommerceGoldPurity["22K"];
}

function parsePricingType(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s.includes("gold") && s.includes("rate")) return EcommercePriceMode.GOLD_RATE_BASED;
  if (s.includes("fixed")) return EcommercePriceMode.FIXED;
  return EcommercePriceMode.GOLD_RATE_BASED;
}

function parseStock(row, map) {
  const stockType = String(cell(row, map, "stock_type") ?? "").toUpperCase();
  const qtyRaw = cell(row, map, "quantity_in_stock");
  if (stockType.includes("MADE") || stockType.includes("ORDER")) {
    return { stockPolicy: EcommerceStockPolicy.MADE_TO_ORDER, quantityOnHand: null };
  }
  if (stockType.includes("TRACK") || stockType.includes("STOCK")) {
    const digits = String(qtyRaw ?? "").replace(/\D/g, "");
    const qty = digits ? Number(digits) : 0;
    return { stockPolicy: EcommerceStockPolicy.QUANTITY_TRACKED, quantityOnHand: qty || 1 };
  }
  return { stockPolicy: EcommerceStockPolicy.MADE_TO_ORDER, quantityOnHand: null };
}

function percentBpsFromAddition(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n < 1) return Math.round(n * 10_000);
  if (n <= 100) return Math.round(n * 100);
  return Math.round(n);
}

function inrToPaise(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100);
}

function listImageRefs(row, map) {
  return [1, 2, 3, 4, 5].map((i) => cell(row, map, `image_link_${i}`)).filter(Boolean);
}

function inferCategoryLabel(sku, fallbackName) {
  const s = String(sku ?? "").toUpperCase().replace(/\s+/g, "");
  if (s.includes("EARING") || s.includes("EARR")) return "Earrings";
  if (s.includes("BANGLE")) return "Bangles";
  if (s.includes("BRACE")) return "Bracelet";
  if (s.includes("RING")) return "Ring";
  return String(fallbackName ?? "Shop").trim();
}

function resolveImagePaths(assetRoot, categoryName, sku, refs) {
  const label = inferCategoryLabel(sku, categoryName);
  const folderKey = label.toLowerCase();
  const folder = CATEGORY_FOLDER[folderKey] ?? label;
  const dir = path.join(assetRoot, folder);
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((f) => /\.(jpe?g|png|webp)$/i.test(f));
  const skuNorm = normToken(sku);
  const picked = [];
  const used = new Set();

  for (const ref of refs) {
    const refNorm = normToken(ref).replace(/bracelet/g, "braclet");
    const tokens = String(ref ?? "")
      .replace(/[^a-zA-Z0-9]+/g, " ")
      .trim()
      .split(/\s+/)
      .map((t) => t.toLowerCase())
      .filter((t) => t.length > 1);
    const match =
      files.find((f) => normToken(f) === refNorm)
      ?? files.find((f) => normToken(f).includes(refNorm))
      ?? files.find((f) => refNorm.includes(normToken(path.parse(f).name)))
      ?? files.find((f) => {
        const fn = normToken(f);
        return tokens.length > 0 && tokens.every((t) => fn.includes(t.replace(/bracelet/g, "braclet")));
      });
    if (match && !used.has(match)) {
      picked.push(path.join(dir, match));
      used.add(match);
    }
  }

  for (const f of files.sort()) {
    if (normToken(f).startsWith(skuNorm) && !used.has(f)) {
      picked.push(path.join(dir, f));
      used.add(f);
    }
  }
  return picked.slice(0, 5);
}

async function createUploadFromFile({
  tenantId,
  ownerId,
  filePath,
  sku,
  index,
  purpose = UploadPurpose.ECOMMERCE_PRODUCT_IMAGE,
}) {
  const raw = fs.readFileSync(filePath);
  const optimized = await optimizeCatalogImageBuffer(raw);
  const baseName = catalogWebpFileName(path.basename(filePath));
  const uploadId = createId("upload");
  const objectKey = prefixStorageObjectKey(
    `${tenantId}/${purpose.toLowerCase()}/${uploadId}/${baseName}`,
  );
  const contentType = optimized.contentType;
  await storageProvider.uploadFile({
    objectKey,
    body: optimized.buffer,
    contentType,
    cacheControl: CATALOG_IMAGE_CACHE_CONTROL,
  });
  await Upload.create({
    _id: uploadId,
    tenantId,
    ownerId,
    purpose,
    fileName: baseName,
    contentType,
    sizeBytes: optimized.buffer.length,
    objectKey,
    status: UploadStatus.UPLOADED,
    attachedEntityType: "ECOMMERCE_PRODUCT",
    expiresAt: new Date(Date.now() + 365 * 86_400_000),
  });
  return uploadId;
}

async function ensureEcommerceGoldRates(req, ownerId) {
  const tenantId = req.auth.tenantId;
  for (const purity of ["22K", "18K", "24K"]) {
    const latest = await EcommerceGoldRate.findOne({ tenantId, purity })
      .sort({ effectiveAt: -1 })
      .lean();
    if (latest?.ratePerGramPaise) continue;
    const schemeRate = await GoldRate.findOne({ tenantId, purity }).sort({ effectiveDate: -1 }).lean();
    const fallback = purity === "22K" ? 725_000 : purity === "18K" ? 580_000 : 780_000;
    const ratePerGramPaise = schemeRate?.ratePerGramPaise ?? fallback;
    await ecommerce.setEcommerceGoldRate({
      ...req,
      body: { purity, ratePerGramPaise, enteredBy: ownerId },
    });
  }
}

async function buildAdminReq(tenantLean, actorUserId) {
  const withCatalog = await attachSubscriptionCatalogPlan(tenantLean);
  return {
    auth: { tenantId: tenantLean._id, id: actorUserId },
    tenant: withCatalog,
    body: {},
    query: {},
    params: {},
    headers: { "user-agent": "wavoo-ecommerce-intake" },
    ip: "127.0.0.1",
  };
}

export async function readWavooProductRows(xlsxPath) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(xlsxPath);
  const rows = [];
  for (const sheet of wb.worksheets) {
    const map = headerMap(sheet);
    if (!map.product_name) continue;
    for (let r = 2; r <= sheet.rowCount; r += 1) {
      const row = sheet.getRow(r);
      const name = cell(row, map, "product_name");
      const sku = cell(row, map, "sku");
      if (!name || !sku || isSampleRow(name, sku)) continue;
      rows.push({ sheet: sheet.name, row: r, map, excelRow: row });
    }
  }
  return rows;
}

export async function importWavooEcommerceCatalog({
  tenantCode,
  assetRoot,
  xlsxPath,
  slugPrefix = "wavoo-",
  seedTag = "wavoo-client-catalog-2026-12",
}) {
  const tenant = await Tenant.findOne({ code: tenantCode });
  if (!tenant) throw new Error(`Tenant ${tenantCode} not found`);

  const owner = await User.findOne({
    tenantId: tenant._id,
    role: TenantRole.TENANT_OWNER,
    status: UserStatus.ACTIVE,
  });
  if (!owner) throw new Error("Tenant owner user not found.");

  const req = await buildAdminReq(tenant.toObject(), owner._id);
  const report = {};
  const taxClassification =
    (await ensureDemoDisplayTaxSettings(req, false, report)) ?? DEMO_TAX_CLASSIFICATION;
  await ensureDemoCheckoutTaxConfig(req, {
    dryRun: false,
    report,
    itemClassification: taxClassification,
    registeredState: "Tamil Nadu",
  });
  await ensureEcommerceGoldRates(req, owner._id);

  const parsedRows = await readWavooProductRows(xlsxPath);
  const categoriesByKey = new Map();
  const categoryIds = new Map();
  let productsCreated = 0;
  let imageUploads = 0;
  const seenSku = new Set();
  const pendingProducts = [];

  for (const entry of parsedRows) {
    const { excelRow: row, map } = entry;
    const sku = String(cell(row, map, "sku")).trim();
    if (seenSku.has(sku)) continue;
    seenSku.add(sku);

    const categoryName = inferCategoryLabel(sku, cell(row, map, "category_name"));
    const catKey = categoryName.toLowerCase();
    if (!categoriesByKey.has(catKey)) {
      categoriesByKey.set(catKey, {
        name: categoryName,
        displayOrder: CATEGORY_ORDER[catKey] ?? 50 + categoriesByKey.size,
        imageUploadId: null,
        coverFilePath: null,
      });
    }

    const imagePaths = resolveImagePaths(
      assetRoot,
      categoryName,
      sku,
      listImageRefs(row, map),
    );
    if (!imagePaths.length) {
      console.warn(`No images for ${sku} (${categoryName}) — skipped`);
      continue;
    }

    const imageUploadIds = [];
    for (let i = 0; i < imagePaths.length; i += 1) {
      imageUploadIds.push(
        await createUploadFromFile({
          tenantId: tenant._id,
          ownerId: owner._id,
          filePath: imagePaths[i],
          sku,
          index: i,
        }),
      );
      imageUploads += 1;
    }

    const catEntry = categoriesByKey.get(catKey);
    if (!catEntry.coverFilePath) {
      catEntry.coverFilePath = imagePaths[0];
    }

    const name = String(cell(row, map, "product_name")).trim();
    const style = cell(row, map, "STYLE ");
    const description = [
      String(cell(row, map, "description") ?? "").trim(),
      style ? String(style).trim() : null,
      `[${seedTag}]`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const priceMode = parsePricingType(cell(row, map, "pricing_type"));
    const featured = yesNo(cell(row, map, "featured"), false);
    const publish = yesNo(cell(row, map, "list_on_shop"), true);
    const schemePurchasePolicy = schemePolicy(cell(row, map, "allow_scheme_purchase"));
    const slug = `${slugPrefix}${normalizeEcommerceSlug(sku)}`;
    const stock = parseStock(row, map);

    /** @type {Record<string, unknown>} */
    const body = {
      name,
      slug,
      sku,
      description,
      featured,
      schemePurchasePolicy,
      imageUploadIds,
      taxClassification,
    };

    if (priceMode === EcommercePriceMode.FIXED) {
      const basePricePaise = inrToPaise(cell(row, map, "list_price_inr"));
      if (basePricePaise == null) {
        console.warn(`Fixed price missing for ${sku} — skipped`);
        continue;
      }
      body.priceMode = EcommercePriceMode.FIXED;
      body.fixedPricing = { basePricePaise };
      const salePaise = inrToPaise(cell(row, map, "sale_price_inr") ?? cell(row, map, "DISCOUNT "));
      if (salePaise != null && salePaise < basePricePaise) {
        body.fixedPricing = { basePricePaise, salePricePaise: salePaise };
      }
    } else {
      const grams = Number(cell(row, map, "gold_weight_grams"));
      if (!Number.isFinite(grams) || grams <= 0) {
        console.warn(`Gold weight missing for ${sku} — skipped`);
        continue;
      }
      body.priceMode = EcommercePriceMode.GOLD_RATE_BASED;
      body.purity = parsePurity(cell(row, map, "gold_purity"));
      body.goldWeightMg = Math.round(grams * 1000);
      body.makingChargeMode = EcommerceMakingChargeMode.PERCENT_OF_GOLD;
      const bps =
        percentBpsFromAddition(cell(row, map, "ADDITION VALUE"))
        || percentBpsFromAddition(cell(row, map, "making_charge_value"));
      body.makingCharge = { percentBps: bps || 2600 };
      body.stoneChargePaise = inrToPaise(cell(row, map, "stone_charges_inr"));
      body.otherChargesPaise = inrToPaise(cell(row, map, "other_charges_inr"));
    }

    pendingProducts.push({
      sku,
      name,
      catKey,
      body: { ...body, categoryId: null },
      publish,
      stock,
      imageCount: imageUploadIds.length,
    });
  }

  for (const [catKey, spec] of categoriesByKey) {
    const slug = `${slugPrefix}${normalizeEcommerceSlug(spec.name)}`;
    let categoryImageUploadId = null;
    if (spec.coverFilePath) {
      categoryImageUploadId = await createUploadFromFile({
        tenantId: tenant._id,
        ownerId: owner._id,
        filePath: spec.coverFilePath,
        sku: `cat-${catKey}`,
        index: 0,
        purpose: UploadPurpose.ECOMMERCE_CATEGORY_IMAGE,
      });
      imageUploads += 1;
    }
    const created = await ecommerce.createCategory({
      ...req,
      body: {
        name: spec.name,
        slug,
        description: `${spec.name} — Wavoo Jewellers online collection. [${seedTag}]`,
        displayOrder: spec.displayOrder,
        active: true,
        imageUploadId: categoryImageUploadId,
      },
    });
    categoryIds.set(catKey, created.id);
  }

  for (const item of pendingProducts) {
    item.body.categoryId = categoryIds.get(item.catKey) ?? null;
    const created = await ecommerce.createProduct({ ...req, body: item.body });
    const productId = created.id;

    if (item.publish) {
      const fresh = await EcommerceProduct.findById(productId);
      await ecommerce.patchProduct({
        ...req,
        params: { productId },
        body: {
          expectedVersion: fresh.version ?? 1,
          status: EcommerceProductStatus.PUBLISHED,
        },
      });
    }

    await EcommerceInventory.findOneAndUpdate(
      { tenantId: tenant._id, productId },
      {
        $set: {
          stockPolicy: item.stock.stockPolicy,
          quantityOnHand: item.stock.quantityOnHand,
        },
        $setOnInsert: {
          _id: createId("einv"),
          tenantId: tenant._id,
          productId,
          version: 1,
        },
      },
      { upsert: true },
    );

    productsCreated += 1;
    console.log(`  + ${item.sku} · ${item.name} (${item.imageCount} images)`);
  }

  return {
    products: productsCreated,
    categories: categoriesByKey.size,
    imageUploads,
    rowsParsed: parsedRows.length,
  };
}