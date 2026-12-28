import { latestStorefrontRate, storefrontRateModel } from "./ecommerce-storefront-rates.js";
import { goldRateFreshness } from "./ecommerce-pricing-policy.js";
import { GoldRate } from "../models/index.js";
import { goldRateForExactDate } from "./gold-rate-lookup.js";
import { isEcommerceOperational, isStorefrontSilverEnabled } from "./ecommerce-access.js";
import { today } from "./date.js";

export async function resolveApplicableSchemeGoldRateId({
  tenantId,
  branchId,
  effectiveDateYmd,
}) {
  const row = await goldRateForExactDate(
    { tenantId, branchId: branchId ?? null },
    effectiveDateYmd,
  );
  return row?._id ?? null;
}

export async function latestApplicableEcommerceGoldRateId(tenantId, purity, at = new Date()) {
  const row = await latestStorefrontRate(tenantId, "GOLD", purity, { at });
  return row?._id ?? null;
}

export async function revalidateSchemeGoldRateNotification(campaign, _tenant) {
  const ymdHint = String(campaign.schemeEffectiveDate ?? "").slice(0, 10);
  if (ymdHint) {
    const businessToday = today();
    if (ymdHint > businessToday) {
      return { ok: false, reason: "NOT_DUE" };
    }
    if (ymdHint < businessToday) {
      return { ok: false, reason: "STALE_BUSINESS_DATE" };
    }
  }
  const rate = await GoldRate.findOne({
    _id: campaign.rateId,
    tenantId: campaign.tenantId,
  }).lean();
  if (!rate) return { ok: false, reason: "RATE_MISSING" };
  const ymd = String(campaign.schemeEffectiveDate ?? rate.effectiveDate).slice(0, 10);
  const businessToday = today();
  if (ymd > businessToday) {
    return { ok: false, reason: "NOT_DUE" };
  }
  if (ymd < businessToday) {
    return { ok: false, reason: "STALE_BUSINESS_DATE" };
  }
  const applicable = await resolveApplicableSchemeGoldRateId({
    tenantId: campaign.tenantId,
    branchId: rate.branchId ?? null,
    effectiveDateYmd: ymd,
  });
  if (applicable !== rate._id) {
    return { ok: false, reason: "RATE_SUPERSEDED" };
  }
  return { ok: true, rate };
}

export async function revalidateEcommerceGoldRateNotification(campaign, tenant) {
  if (!isEcommerceOperational(tenant)) {
    return { ok: false, reason: "STORE_INACTIVE" };
  }
  const metal = campaign.rateMetal ?? "GOLD";
  if (metal === "SILVER" && !isStorefrontSilverEnabled(tenant)) {
    return { ok: false, reason: "STORE_INACTIVE" };
  }
  const rate = await storefrontRateModel(metal).findOne({
    _id: campaign.rateId,
    tenantId: campaign.tenantId,
  }).lean();
  if (!rate) return { ok: false, reason: "RATE_MISSING" };
  const applicable = await latestStorefrontRate(campaign.tenantId, metal, rate.purity);
  if (metal === "SILVER" && !goldRateFreshness(rate).fresh) {
    return { ok: false, reason: "RATE_UNAVAILABLE" };
  }
  if (applicable?._id !== rate._id) {
    return { ok: false, reason: "RATE_SUPERSEDED" };
  }
  return { ok: true, rate };
}
