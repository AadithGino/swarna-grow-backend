import { EcommercePriceMode } from "../constants/enums.js";
import { EcommerceGoldRate, EcommerceSilverRate } from "../models/index.js";

export function storefrontRateModel(metal) {
  return metal === "SILVER" ? EcommerceSilverRate : EcommerceGoldRate;
}

export function productRateIdentity(product) {
  if (product.priceMode === EcommercePriceMode.SILVER_RATE_BASED) {
    return { metal: "SILVER", purity: product.silverPurity, weightMg: product.silverWeightMg };
  }
  if (product.priceMode === EcommercePriceMode.GOLD_RATE_BASED) {
    return { metal: "GOLD", purity: product.purity, weightMg: product.goldWeightMg };
  }
  return null;
}

export function latestStorefrontRate(tenantId, metal, purity, { at = new Date(), session } = {}) {
  if (!purity) return null;
  return storefrontRateModel(metal)
    .findOne({ tenantId, purity, effectiveAt: { $lte: at } })
    .sort({ effectiveAt: -1, createdAt: -1, _id: -1 })
    .session(session ?? null)
    .lean();
}

export function latestProductRate(tenantId, product, options) {
  const identity = productRateIdentity(product);
  return identity && latestStorefrontRate(tenantId, identity.metal, identity.purity, options);
}

export function productRateKey(product) {
  const identity = productRateIdentity(product);
  return identity?.purity ? `${identity.metal}:${identity.purity}` : null;
}

export async function loadProductRates(tenantId, products, options) {
  const unique = new Map();
  for (const product of products) {
    const key = productRateKey(product);
    if (key) unique.set(key, product);
  }
  const entries = await Promise.all(
    Array.from(unique, async ([key, product]) => [key, await latestProductRate(tenantId, product, options)]),
  );
  return new Map(entries);
}
