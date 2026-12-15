import { errors } from "../lib/app-error.js";
import { parseAkgsmaBoard } from "../lib/akgsma-board.js";
import { historyMatchingOfficial, parseDaily22kHistory } from "../lib/daily-22k-history.js";
import { quoteAiraSell, rupeesFromPaise } from "../lib/aira-sell-quote.js";
import { createId } from "../lib/ids.js";
import { AiraGoldBoardReading, AiraSellQuote, Tenant } from "../models/index.js";
import { alertAiraSellQuote } from "./staff-notifications/staff-alerts.js";

const BOARD_URL = "https://www.akgsma.com/";
const HISTORY_PAGE_URL = "https://www.livegoldkerala.com/news";
const STALE_MS = 15 * 60 * 1000;
const HISTORY_LIMIT = 60;
const CHART_DAYS = 10;
export const AIRA_TENANT_CODE = "AIRA";

function readingDto(row) {
  return {
    at: row.fetchedAt instanceof Date ? row.fetchedAt.toISOString() : new Date(row.fetchedAt).toISOString(),
    rateDate: row.rateDate,
    gold22kPerGramRupees: row.gold22kRupees,
    gold18kPerGramRupees: row.gold18kRupees ?? null,
    silverPerGramRupees: row.silverRupees ?? null,
  };
}

function dailyNewestFirst(rowsNewestFirst) {
  const seen = new Set();
  const daily = [];
  for (const row of rowsNewestFirst) {
    if (seen.has(row.rateDate)) continue;
    seen.add(row.rateDate);
    daily.push(row);
    if (daily.length === CHART_DAYS) break;
  }
  return daily;
}

export function presentPublicBoard(rowsNewestFirst) {
  const daily = dailyNewestFirst(rowsNewestFirst);
  const newest = daily[0];
  if (!newest) return null;
  const previous = daily[1];
  const changeRupees = previous ? newest.gold22kRupees - previous.gold22kRupees : null;
  const history = [...daily].reverse().map(readingDto);
  return {
    source: "AKGSMA",
    rateDate: newest.rateDate,
    fetchedAt: readingDto(newest).at,
    gold22k: {
      perGramRupees: newest.gold22kRupees,
      changeRupees,
    },
    gold18k: newest.gold18kRupees == null ? null : { perGramRupees: newest.gold18kRupees },
    silver: newest.silverRupees == null ? null : { perGramRupees: newest.silverRupees },
    history,
  };
}

async function latestReadings() {
  return AiraGoldBoardReading.find().sort({ fetchedAt: -1 }).limit(HISTORY_LIMIT).lean();
}

function fetchedAtForRateDate(rateDate) {
  const [year, month, day] = rateDate.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day, 4, 30));
}

async function ensureRecentHistory({ fetchImpl, official }) {
  if (!official?.rateDate || official.gold22kRupees == null) return;
  const existing = await AiraGoldBoardReading.find().select("rateDate").lean();
  const have = new Set(existing.map((row) => row.rateDate));
  if (have.size >= CHART_DAYS) return;
  let html;
  try {
    const response = await fetchImpl(HISTORY_PAGE_URL, {
      headers: { "User-Agent": "SwarnaGrow/aira-gold-rate", Accept: "text/html" },
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) return;
    html = await response.text();
  } catch {
    return;
  }
  const days = historyMatchingOfficial(parseDaily22kHistory(html), official, CHART_DAYS);
  for (const day of days) {
    if (have.has(day.rateDate)) continue;
    try {
      await AiraGoldBoardReading.create({
        _id: createId("agr"),
        source: "AKGSMA",
        rateDate: day.rateDate,
        gold22kRupees: day.gold22kRupees,
        fetchedAt: fetchedAtForRateDate(day.rateDate),
      });
      have.add(day.rateDate);
    } catch (error) {
      if (error?.code !== 11000) throw error;
    }
  }
}

export async function refreshAkgsmaBoard({ fetchImpl = fetch, now = new Date(), force = false } = {}) {
  const latest = await AiraGoldBoardReading.findOne().sort({ fetchedAt: -1 }).lean();
  if (!force && latest && now.getTime() - new Date(latest.fetchedAt).getTime() < STALE_MS) {
    await ensureRecentHistory({
      fetchImpl,
      official: { rateDate: latest.rateDate, gold22kRupees: latest.gold22kRupees },
    });
    return { refreshed: false, board: presentPublicBoard(await latestReadings()) };
  }
  let html;
  try {
    const response = await fetchImpl(BOARD_URL, {
      headers: { "User-Agent": "SwarnaGrow/aira-gold-rate", Accept: "text/html" },
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) throw new Error(`AKGSMA responded ${response.status}`);
    html = await response.text();
  } catch (error) {
    if (latest) return { refreshed: false, stale: true, board: presentPublicBoard(await latestReadings()) };
    throw errors.dependency("The AKGSMA gold board is unavailable right now.");
  }
  const parsed = parseAkgsmaBoard(html);
  if (!parsed) {
    if (latest) return { refreshed: false, stale: true, board: presentPublicBoard(await latestReadings()) };
    throw errors.dependency("The AKGSMA gold board could not be read.");
  }
  const same = latest
    && latest.rateDate === parsed.rateDate
    && latest.gold22kRupees === parsed.gold22kRupees
    && (latest.gold18kRupees ?? null) === parsed.gold18kRupees
    && (latest.silverRupees ?? null) === parsed.silverRupees;
  if (!same) {
    try {
      await AiraGoldBoardReading.create({
        _id: createId("agr"),
        source: "AKGSMA",
        rateDate: parsed.rateDate,
        gold22kRupees: parsed.gold22kRupees,
        ...(parsed.gold18kRupees == null ? {} : { gold18kRupees: parsed.gold18kRupees }),
        ...(parsed.silverRupees == null ? {} : { silverRupees: parsed.silverRupees }),
        fetchedAt: now,
      });
    } catch (error) {
      if (error?.code !== 11000) throw error;
    }
  }
  await ensureRecentHistory({ fetchImpl, official: parsed });
  return { refreshed: !same, board: presentPublicBoard(await latestReadings()) };
}

export async function getPublicAiraGoldRate() {
  const result = await refreshAkgsmaBoard();
  if (!result.board) throw errors.dependency("The AKGSMA gold board is unavailable right now.");
  return result.board;
}

async function airaTenant() {
  const tenant = await Tenant.findOne({ code: AIRA_TENANT_CODE, status: "ACTIVE" }).select("_id code").lean();
  if (!tenant) throw errors.dependency("Aira Gold is not available right now.");
  return tenant;
}

export function presentSellQuote(row) {
  return {
    id: row._id,
    mobile: row.mobile,
    grams: Number(row.gramsMilli) / 1000,
    rateDate: row.rateDate,
    ratePerGramRupees: row.rateRupeesPerGram,
    goldValueRupees: rupeesFromPaise(row.goldValuePaise),
    serviceChargePercent: row.serviceChargeBps / 100,
    serviceChargeRupees: rupeesFromPaise(row.serviceChargePaise),
    payoutRupees: rupeesFromPaise(row.payoutPaise),
    status: row.status,
    createdAt: row.createdAt,
    contactedAt: row.contactedAt ?? null,
  };
}

export async function createAiraSellQuote({ mobile, gramsMilli }) {
  const tenant = await airaTenant();
  const board = await getPublicAiraGoldRate();
  const quote = quoteAiraSell({ gramsMilli, rateRupeesPerGram: board.gold22k.perGramRupees });
  const row = await AiraSellQuote.create({
    _id: createId("asq"),
    tenantId: tenant._id,
    mobile,
    gramsMilli: quote.gramsMilli,
    rateDate: board.rateDate,
    rateRupeesPerGram: quote.rateRupeesPerGram,
    goldValuePaise: quote.goldValuePaise,
    serviceChargePaise: quote.serviceChargePaise,
    payoutPaise: quote.payoutPaise,
    serviceChargeBps: quote.serviceChargeBps,
    status: "NEW",
  });
  alertAiraSellQuote(row.toObject());
  return presentSellQuote(row.toObject());
}

export async function listAiraSellQuotes(tenantId, { status } = {}) {
  const filter = { tenantId };
  if (status) filter.status = status;
  const rows = await AiraSellQuote.find(filter).sort({ createdAt: -1 }).limit(100).lean();
  return rows.map(presentSellQuote);
}

export async function markAiraSellQuoteContacted({ tenantId, quoteId, userId }) {
  const row = await AiraSellQuote.findOneAndUpdate(
    { _id: quoteId, tenantId },
    { $set: { status: "CONTACTED", contactedAt: new Date(), contactedBy: userId } },
    { new: true },
  ).lean();
  if (!row) throw errors.notFound("Sell quote");
  return presentSellQuote(row);
}
