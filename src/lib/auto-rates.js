/**
 * Pure helpers for automatic gold rates (tenant.settings.autoRates).
 * Money is integer paise; boards publish whole rupees per gram before GST.
 */

export const AUTO_RATE_SOURCE = "AKGSMA_AUTO";
export const NEBULA_AUTO_SOURCE = "NEBULA_AUTO";
export const AUTO_RATE_SOURCES = ["AKGSMA", "NEBULA"];
export const NEBULA_DEFAULT_CITY = "Ernakulam";

/** Purities the AKGSMA board can supply today. Nebula can also supply 24K. */
export const AUTO_RATE_ECOMMERCE_PURITIES = ["18K", "22K"];
export const NEBULA_ECOMMERCE_PURITIES = ["18K", "22K", "24K"];

export const AUTO_RATE_ADJUSTMENT_TYPES = ["NONE", "PERCENT", "PER_GRAM"];
export const AUTO_RATE_INTERVALS = [
  "EVERY_10_MIN",
  "EVERY_30_MIN",
  "HOURLY",
  "EVERY_6_HOURS",
  "EVERY_12_HOURS",
  "DAILY",
];

export const AUTO_RATE_INTERVAL_MS = Object.freeze({
  EVERY_10_MIN: 10 * 60_000,
  EVERY_30_MIN: 30 * 60_000,
  HOURLY: 60 * 60_000,
  EVERY_6_HOURS: 6 * 60 * 60_000,
  EVERY_12_HOURS: 12 * 60 * 60_000,
});

/** Largest margin a jeweller can add or take off: ±10% or ±₹1,000 per gram. */
export const AUTO_RATE_MAX_ADJUSTMENT_BPS = 1_000;
export const AUTO_RATE_MAX_ADJUSTMENT_PAISE = 100_000;

const DEFAULT_ADJUSTMENT = Object.freeze({ type: "NONE", bps: 0, paisePerGram: 0 });

export function isAutoRateSource(source) {
  return source === AUTO_RATE_SOURCE || source === NEBULA_AUTO_SOURCE;
}

/** What the admin screens show for a stored rate row. */
export function rateSourceKind(source) {
  if (source === AUTO_RATE_SOURCE) return AUTO_RATE_SOURCE;
  if (source === NEBULA_AUTO_SOURCE) return NEBULA_AUTO_SOURCE;
  return "MANUAL";
}

export function normalizeAdjustment(raw) {
  const type = AUTO_RATE_ADJUSTMENT_TYPES.includes(raw?.type) ? raw.type : "NONE";
  if (type === "PERCENT") {
    const bps = Math.trunc(Number(raw?.bps));
    return { type, bps: Number.isFinite(bps) ? bps : 0, paisePerGram: 0 };
  }
  if (type === "PER_GRAM") {
    const paisePerGram = Math.trunc(Number(raw?.paisePerGram));
    return { type, bps: 0, paisePerGram: Number.isFinite(paisePerGram) ? paisePerGram : 0 };
  }
  return { ...DEFAULT_ADJUSTMENT };
}

/** Board rupees per gram plus the jeweller's margin, as integer paise per gram (never below 1). */
export function adjustedRatePaise(boardRupees, adjustmentInput) {
  const base = Number(boardRupees) * 100;
  if (!Number.isSafeInteger(base) || base <= 0) return null;
  const adjustment = normalizeAdjustment(adjustmentInput);
  let paise = base;
  if (adjustment.type === "PERCENT") paise = Math.round((base * (10_000 + adjustment.bps)) / 10_000);
  if (adjustment.type === "PER_GRAM") paise = base + adjustment.paisePerGram;
  return paise >= 1 ? paise : null;
}

export function normalizeInterval(raw, fallback = "DAILY") {
  return AUTO_RATE_INTERVALS.includes(raw) ? raw : fallback;
}

export function normalizeSource(raw) {
  return raw === "NEBULA" ? "NEBULA" : "AKGSMA";
}

export function autoRateCityOf(tenant) {
  const city = String(tenant?.settings?.autoRates?.city ?? "").trim();
  return city || NEBULA_DEFAULT_CITY;
}

function sectionOf(raw, { ecommerce = false, fallbackInterval = "DAILY" } = {}) {
  const source = normalizeSource(raw?.source);
  const allowed = ecommerce
    ? (source === "NEBULA" ? NEBULA_ECOMMERCE_PURITIES : AUTO_RATE_ECOMMERCE_PURITIES)
    : null;
  const section = {
    enabled: Boolean(raw?.enabled),
    notify: Boolean(raw?.notify),
    source,
    interval: normalizeInterval(raw?.interval, source === "NEBULA" ? fallbackInterval : "EVERY_10_MIN"),
    adjustment: normalizeAdjustment(raw?.adjustment),
  };
  if (ecommerce) {
    const picked = Array.isArray(raw?.purities)
      ? allowed.filter((purity) => raw.purities.includes(purity))
      : [...(source === "NEBULA" ? ["18K", "22K"] : AUTO_RATE_ECOMMERCE_PURITIES)];
    section.purities = picked;
  }
  return section;
}

function digitalMetalsSectionOf(raw) {
  return {
    enabled: Boolean(raw?.enabled),
    interval: normalizeInterval(raw?.interval, "EVERY_10_MIN"),
    buyAdjustment: normalizeAdjustment(raw?.buyAdjustment),
    sellAdjustment: normalizeAdjustment(raw?.sellAdjustment ?? { type: "PER_GRAM", paisePerGram: 0 }),
  };
}

/** Settings as stored, with defaults filled in (everything off until the jeweller opts in). */
export function autoRateSettingsOf(tenant) {
  const raw = tenant?.settings?.autoRates ?? {};
  return {
    city: autoRateCityOf(tenant),
    scheme: sectionOf(raw.scheme, { fallbackInterval: "DAILY" }),
    ecommerce: sectionOf(raw.ecommerce, { ecommerce: true, fallbackInterval: "HOURLY" }),
    digitalMetals: digitalMetalsSectionOf(raw.digitalMetals),
  };
}

/** True when this section is due to write again. */
export function intervalDue(interval, lastAppliedAt, now = new Date()) {
  if (!lastAppliedAt) return true;
  const last = new Date(lastAppliedAt);
  if (Number.isNaN(last.getTime())) return true;
  if (interval === "DAILY") return istYmd(last) !== istYmd(now);
  const wait = AUTO_RATE_INTERVAL_MS[interval] ?? AUTO_RATE_INTERVAL_MS.HOURLY;
  return now.getTime() - last.getTime() >= wait;
}

/** India calendar day (YYYY-MM-DD) for an instant. */
export function istYmd(date = new Date()) {
  return new Date(date.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);
}

/** The instant India's calendar day for `date` began. */
export function istDayStart(date = new Date()) {
  return new Date(`${istYmd(date)}T00:00:00+05:30`);
}

/** Board rupees per gram for a purity, or null when the board does not publish it. */
export function boardRupeesFor(board, purity) {
  if (!board) return null;
  if (purity === "24K") return board.gold24k?.perGramRupees ?? board.gold24kRupees ?? null;
  if (purity === "22K") return board.gold22k?.perGramRupees ?? board.gold22kRupees ?? null;
  if (purity === "18K") return board.gold18k?.perGramRupees ?? board.gold18kRupees ?? null;
  return null;
}
