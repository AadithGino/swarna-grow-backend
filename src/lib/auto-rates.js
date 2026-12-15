/**
 * Pure helpers for "update my rates from the AKGSMA board" (tenant.settings.autoRates).
 * Money is integer paise; the board publishes whole rupees per gram.
 */

export const AUTO_RATE_SOURCE = "AKGSMA_AUTO";

/** Purities the AKGSMA board can supply today. 24K needs another source. */
export const AUTO_RATE_ECOMMERCE_PURITIES = ["18K", "22K"];

export const AUTO_RATE_ADJUSTMENT_TYPES = ["NONE", "PERCENT", "PER_GRAM"];

/** Largest margin a jeweller can add or take off: ±10% or ±₹1,000 per gram. */
export const AUTO_RATE_MAX_ADJUSTMENT_BPS = 1_000;
export const AUTO_RATE_MAX_ADJUSTMENT_PAISE = 100_000;

const DEFAULT_ADJUSTMENT = Object.freeze({ type: "NONE", bps: 0, paisePerGram: 0 });

export function isAutoRateSource(source) {
  return source === AUTO_RATE_SOURCE;
}

/** What the admin screens show for a stored rate row. */
export function rateSourceKind(source) {
  return isAutoRateSource(source) ? AUTO_RATE_SOURCE : "MANUAL";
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

function sectionOf(raw, { ecommerce = false } = {}) {
  const section = {
    enabled: Boolean(raw?.enabled),
    notify: Boolean(raw?.notify),
    adjustment: normalizeAdjustment(raw?.adjustment),
  };
  if (ecommerce) {
    const picked = Array.isArray(raw?.purities)
      ? AUTO_RATE_ECOMMERCE_PURITIES.filter((purity) => raw.purities.includes(purity))
      : [...AUTO_RATE_ECOMMERCE_PURITIES];
    section.purities = picked;
  }
  return section;
}

/** Settings as stored, with defaults filled in (everything off until the jeweller opts in). */
export function autoRateSettingsOf(tenant) {
  const raw = tenant?.settings?.autoRates ?? {};
  return {
    scheme: sectionOf(raw.scheme),
    ecommerce: sectionOf(raw.ecommerce, { ecommerce: true }),
  };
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
  if (purity === "22K") return board.gold22k?.perGramRupees ?? null;
  if (purity === "18K") return board.gold18k?.perGramRupees ?? null;
  return null;
}
