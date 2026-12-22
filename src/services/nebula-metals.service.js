/**
 * Fetch and store Nebula Metals city gold rates. One live retail call per city
 * serves every tenant that picked that city. Prices are stored before GST.
 */
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import { createId } from "../lib/ids.js";
import {
  NEBULA_DEFAULT_CITY,
  canonicalNebulaCity,
  parseNebulaCities,
  parseNebulaGoldPrice,
} from "../lib/nebula-metals.js";
import { istYmd } from "../lib/auto-rates.js";
import { NebulaMetalRateReading } from "../models/index.js";

const DEFAULT_BASE_URL = "https://workspace.nebulaapi.com";
const FETCH_TIMEOUT_MS = 12_000;
const CITY_CACHE_MS = 24 * 60 * 60 * 1000;

let fetchOverride = null;
let cityCache = { at: 0, cities: null };

export function setNebulaFetchForTests(fn) {
  fetchOverride = fn ?? null;
  cityCache = { at: 0, cities: null };
}

function apiKey() {
  return String(env.NEBULA_METALS_API_KEY ?? "").trim();
}

function baseUrl() {
  return String(env.NEBULA_METALS_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/$/, "");
}

export function nebulaConfigured() {
  return Boolean(apiKey()) || Boolean(fetchOverride);
}

async function nebulaGet(path, { fetchImpl } = {}) {
  const fetcher = fetchImpl ?? fetchOverride ?? fetch;
  const headers = { Accept: "application/json" };
  if (apiKey()) headers["x-api-key"] = apiKey();
  const response = await fetcher(`${baseUrl()}${path}`, {
    headers,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const body = await response.json().catch(() => null);
  return { ok: response.ok, status: response.status, body };
}

function presentReading(row) {
  if (!row) return null;
  return {
    source: "NEBULA",
    city: row.city,
    rateDate: row.rateDate,
    fetchedAt: row.fetchedAt instanceof Date ? row.fetchedAt.toISOString() : new Date(row.fetchedAt).toISOString(),
    gold24k: { perGramRupees: row.gold24kRupees ?? null },
    gold22k: { perGramRupees: row.gold22kRupees ?? null },
    gold18k: { perGramRupees: row.gold18kRupees ?? null },
    confidence: row.confidence ?? null,
    stale: Boolean(row.stale),
    lastVerifiedAt: row.lastVerifiedAt
      ? (row.lastVerifiedAt instanceof Date ? row.lastVerifiedAt.toISOString() : new Date(row.lastVerifiedAt).toISOString())
      : null,
  };
}

async function latestReading(city) {
  return NebulaMetalRateReading.findOne({ city }).sort({ fetchedAt: -1 }).lean();
}

async function previousDayReading(city, rateDate) {
  return NebulaMetalRateReading.findOne({ city, rateDate: { $lt: rateDate } }).sort({ rateDate: -1, fetchedAt: -1 }).lean();
}

export async function listNebulaCities({ fetchImpl } = {}) {
  if (cityCache.cities && Date.now() - cityCache.at < CITY_CACHE_MS) return cityCache.cities;
  try {
    const { ok, body } = await nebulaGet("/metals/cities", { fetchImpl });
    const cities = ok ? parseNebulaCities(body) : [];
    if (cities.length) {
      cityCache = { at: Date.now(), cities };
      return cities;
    }
  } catch (error) {
    logger.warn({ err: error?.message }, "Nebula city list unavailable");
  }
  return cityCache.cities ?? [NEBULA_DEFAULT_CITY];
}

export async function assertNebulaCity(city, { fetchImpl } = {}) {
  const canonical = canonicalNebulaCity(city);
  const cities = await listNebulaCities({ fetchImpl });
  const match = cities.find((name) => name.toLowerCase() === canonical.toLowerCase());
  return match ?? null;
}

/** Live retail gold for one city, from cache when the last fetch is still fresh. */
export async function refreshNebulaCityRate(cityInput, { now = new Date(), fetchImpl, maxAgeMs = 9 * 60_000 } = {}) {
  const city = canonicalNebulaCity(cityInput);
  const latest = await latestReading(city);
  if (latest && now.getTime() - new Date(latest.fetchedAt).getTime() < maxAgeMs) {
    return { refreshed: false, board: await withChange(presentReading(latest)) };
  }
  if (!nebulaConfigured() && !fetchImpl) {
    return { refreshed: false, board: latest ? await withChange(presentReading(latest), true) : null, reason: "NEBULA_NOT_CONFIGURED" };
  }
  let parsed;
  try {
    const { ok, status, body } = await nebulaGet(
      `/gold_price?level=retail&city=${encodeURIComponent(city)}&rate=live`,
      { fetchImpl },
    );
    if (!ok) throw new Error(`Nebula responded ${status}`);
    parsed = parseNebulaGoldPrice(body, { city });
    if (!parsed?.gold22kRupees) throw new Error("Nebula gold payload missing 22K");
  } catch (error) {
    logger.warn({ err: error?.message, city }, "Nebula gold rate unavailable");
    if (latest) return { refreshed: false, stale: true, board: await withChange(presentReading(latest), true) };
    return { refreshed: false, board: null, reason: "BOARD_UNAVAILABLE" };
  }

  const rateDate = parsed.rateDate ?? istYmd(now);
  const same = latest
    && latest.rateDate === rateDate
    && latest.gold22kRupees === parsed.gold22kRupees
    && (latest.gold18kRupees ?? null) === (parsed.gold18kRupees ?? null)
    && (latest.gold24kRupees ?? null) === (parsed.gold24kRupees ?? null);
  if (!same) {
    try {
      await NebulaMetalRateReading.create({
        _id: createId("nmr"),
        source: "NEBULA",
        city,
        rateDate,
        gold22kRupees: parsed.gold22kRupees,
        ...(parsed.gold24kRupees == null ? {} : { gold24kRupees: parsed.gold24kRupees }),
        ...(parsed.gold18kRupees == null ? {} : { gold18kRupees: parsed.gold18kRupees }),
        confidence: parsed.confidence,
        stale: parsed.stale,
        lastVerifiedAt: parsed.lastVerifiedAt,
        fetchedAt: now,
      });
    } catch (error) {
      logger.warn({ err: error?.message, city }, "Nebula gold reading was not stored");
    }
  } else if (latest) {
    await NebulaMetalRateReading.updateOne(
      { _id: latest._id },
      { $set: { fetchedAt: now, stale: parsed.stale, confidence: parsed.confidence } },
    );
  }
  const stored = same ? { ...latest, fetchedAt: now, stale: parsed.stale } : await latestReading(city);
  return { refreshed: !same, board: await withChange(presentReading(stored ?? { ...parsed, city, rateDate, fetchedAt: now })) };
}

async function withChange(board, stale = false) {
  if (!board) return null;
  const previous = await previousDayReading(board.city, board.rateDate);
  const newest = board.gold22k?.perGramRupees;
  const prior = previous?.gold22kRupees;
  const changeRupees = Number.isFinite(newest) && Number.isFinite(prior) ? newest - prior : null;
  return {
    ...board,
    stale: stale || board.stale,
    gold22k: { ...board.gold22k, changeRupees },
  };
}

export async function currentNebulaBoard(city, opts = {}) {
  const result = await refreshNebulaCityRate(city, opts);
  return result.board;
}
