/**
 * Parse Nebula Metals gold_price payloads. Jeweller boards in this product are stored
 * before GST, so auto-rates use basePricePerGram.
 */

export const NEBULA_DEFAULT_CITY = "Ernakulam";

const CITY_ALIASES = Object.freeze({
  kochi: "Ernakulam",
  cochin: "Ernakulam",
  ernakulam: "Ernakulam",
  trivandrum: "Thiruvananthapuram",
  calicut: "Kozhikode",
});

function rupees(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n);
}

/** Canonical Nebula city name, including common Kerala aliases. */
export function canonicalNebulaCity(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return NEBULA_DEFAULT_CITY;
  return CITY_ALIASES[trimmed.toLowerCase()] ?? trimmed;
}

export function parseNebulaGoldPrice(payload, { city } = {}) {
  if (!payload || payload.success === false) return null;
  const prices = payload.prices ?? payload.results?.[0]?.prices;
  if (!prices) return null;
  const gold24k = rupees(prices.gold24k?.basePricePerGram);
  const gold22k = rupees(prices.gold22k?.basePricePerGram);
  const gold18k = rupees(prices.gold18k?.basePricePerGram);
  if (gold22k == null && gold24k == null) return null;
  const verifiedMs = Number(payload.metadata?.last_verified_against_market);
  const verifiedIso = payload.metadata?.last_verified_against_market_iso;
  return {
    source: "NEBULA",
    city: payload.city ?? payload.results?.[0]?.city ?? city ?? null,
    rateDate: typeof payload.date === "string" ? payload.date : null,
    gold24kRupees: gold24k,
    gold22kRupees: gold22k,
    gold18kRupees: gold18k,
    gold24kInclGstRupees: rupees(prices.gold24k?.pricePerGram),
    gold22kInclGstRupees: rupees(prices.gold22k?.pricePerGram),
    gold18kInclGstRupees: rupees(prices.gold18k?.pricePerGram),
    confidence: payload.metadata?.confidence ?? null,
    stale: payload.metadata?.source_details?.engine?.stale === true,
    lastVerifiedAt: Number.isFinite(verifiedMs)
      ? new Date(verifiedMs)
      : verifiedIso
        ? new Date(verifiedIso)
        : null,
    fetchedAt: payload.timestamp ? new Date(payload.timestamp) : new Date(),
  };
}

export function parseNebulaCities(payload) {
  const list = Array.isArray(payload?.cities) ? payload.cities : [];
  return [...new Set(list.map((name) => String(name ?? "").trim()).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b),
  );
}
