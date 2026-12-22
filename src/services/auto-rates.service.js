/**
 * Keep opted-in jewellers' scheme, store and digital-metal gold rates in step with
 * the AKGSMA board or a Nebula city rate.
 *
 * - One board fetch serves every tenant on that source (and city, for Nebula).
 * - A rate is written only when the board is dated today in India.
 * - A rate staff typed in today always wins; auto never overwrites it.
 * - AKGSMA writes source "AKGSMA_AUTO". Nebula writes source "NEBULA_AUTO".
 */
import { logger } from "../config/logger.js";
import { errors } from "../lib/app-error.js";
import { AuditEntityType } from "../constants/enums.js";
import { presentDigitalMetalsAccessState } from "../lib/digital-metals-access.js";
import { assertEcommerceCatalogWrite } from "../lib/ecommerce-access.js";
import {
  AUTO_RATE_SOURCE,
  NEBULA_AUTO_SOURCE,
  adjustedRatePaise,
  autoRateSettingsOf,
  boardRupeesFor,
  intervalDue,
  isAutoRateSource,
  istDayStart,
  istYmd,
} from "../lib/auto-rates.js";
import { createId } from "../lib/ids.js";
import { moneyRef } from "../lib/money.js";
import { withTransaction } from "../lib/transaction.js";
import { DigitalMetalRateVersion, EcommerceGoldRate, GoldRate, Tenant } from "../models/index.js";
import { writeAudit } from "./audit.service.js";
import { refreshAkgsmaBoard } from "./aira-gold.service.js";
import {
  currentNebulaBoard,
  listNebulaCities,
  nebulaConfigured,
  refreshNebulaCityRate,
  setNebulaFetchForTests,
} from "./nebula-metals.service.js";
import {
  buildEcommerceGoldRateNotificationIntent,
  buildSchemeGoldRateNotificationIntent,
  finalizeRateNotificationAfterCommit,
  persistRateNotificationIntent,
} from "./gold-rate-notification.service.js";

/** A board that jumps more than this in a day is more likely a misread than a market move. */
const MAX_BOARD_DAILY_MOVE = 0.1;
const ECOMMERCE_NOTIFY_PURITY = "22K";
const DIGITAL_GOLD = { metal: "GOLD", finenessPpm: 999_000 };

function systemReq(tenantId) {
  return {
    auth: { id: "auto-rates", tenantId, type: "SYSTEM" },
    headers: {},
    ip: "auto-rates",
    scope: {},
  };
}

function sourceOf(board) {
  return board?.source === "NEBULA" ? NEBULA_AUTO_SOURCE : AUTO_RATE_SOURCE;
}

/** Today's board, or why it cannot be used yet. */
export function boardUsability(board, now = new Date()) {
  if (!board) return { usable: false, reason: "BOARD_UNAVAILABLE" };
  if (board.rateDate !== istYmd(now)) return { usable: false, reason: "BOARD_NOT_TODAY" };
  if (board.source === "NEBULA" && (board.stale || board.confidence === "low")) {
    return { usable: false, reason: "BOARD_UNAVAILABLE" };
  }
  const change = board.gold22k?.changeRupees;
  const newest = board.gold22k?.perGramRupees;
  if (Number.isFinite(change) && Number.isFinite(newest) && newest - change > 0) {
    if (Math.abs(change) / (newest - change) > MAX_BOARD_DAILY_MOVE) {
      return { usable: false, reason: "BOARD_MOVE_UNUSUAL" };
    }
  }
  return { usable: true, reason: null };
}

let fetchOverride = null;
/** Tests point the board fetch at a stub so nothing reaches the network. */
export function setAutoRateFetchForTests(fn) {
  fetchOverride = fn ?? null;
}

export { setNebulaFetchForTests };

async function currentBoard({ now, fetchImpl } = {}) {
  const fetcher = fetchImpl ?? fetchOverride;
  try {
    const result = await refreshAkgsmaBoard({ now, ...(fetcher ? { fetchImpl: fetcher } : {}) });
    return result.board ?? null;
  } catch (error) {
    logger.warn({ err: error?.message }, "Auto rates: AKGSMA board unavailable");
    return null;
  }
}

async function alreadyAutoToday({ tenantId, source, now, kind }) {
  const dayStart = istDayStart(now);
  if (kind === "scheme") {
    return Boolean(await GoldRate.exists({
      tenantId, branchId: null, source, effectiveDate: istYmd(now), createdAt: { $gte: dayStart },
    }));
  }
  return Boolean(await EcommerceGoldRate.exists({
    tenantId, source, createdAt: { $gte: dayStart },
  }));
}

async function applySchemeRate({ tenant, settings, board, now, respectInterval }) {
  const section = settings.scheme;
  if (!section.enabled) return { status: "OFF" };
  const boardRupees = boardRupeesFor(board, "22K");
  const ratePaise = adjustedRatePaise(boardRupees, section.adjustment);
  if (ratePaise == null) return { status: "NO_BOARD_RATE" };
  const marketPaise = boardRupees * 100;
  const today = istYmd(now);
  const source = sourceOf(board);
  const latest = await GoldRate.findOne({
    tenantId: tenant._id,
    branchId: null,
    purity: "22K",
    effectiveDate: today,
  })
    .sort({ createdAt: -1 })
    .lean();
  if (latest && !isAutoRateSource(latest.source)) return { status: "MANUAL_RATE_PRESENT" };
  if (respectInterval && latest && isAutoRateSource(latest.source) && !intervalDue(section.interval, latest.createdAt, now)) {
    return { status: "INTERVAL_WAIT", ratePerGramPaise: latest.ratePerGramPaise };
  }
  if (latest && latest.ratePerGramPaise === ratePaise && latest.marketRatePerGramPaise === marketPaise) {
    return { status: "UNCHANGED", ratePerGramPaise: ratePaise };
  }

  const req = systemReq(tenant._id);
  let campaignId = null;
  const notify = section.notify && !(board.source === "NEBULA" && await alreadyAutoToday({
    tenantId: tenant._id, source, now, kind: "scheme",
  }));
  const created = await withTransaction(async (session) => {
    const rate = (
      await GoldRate.create(
        [
          {
            _id: createId("grt"),
            tenantId: tenant._id,
            branchId: null,
            effectiveDate: today,
            ratePerGramPaise: ratePaise,
            marketRatePerGramPaise: marketPaise,
            purity: "22K",
            source,
            enteredBy: "auto-rates",
            createdAt: now,
            updatedAt: now,
          },
        ],
        { session },
      )
    )[0];
    await writeAudit({
      req,
      action: "GOLD_RATE_SET",
      entityType: AuditEntityType.GOLD_RATE,
      entityId: rate._id,
      after: rate.toObject(),
      metadata: { source, boardRateDate: board.rateDate, city: board.city ?? null },
      actorType: "SYSTEM",
      session,
    });
    if (notify) {
      const intent = buildSchemeGoldRateNotificationIntent(req, rate.toObject());
      if (!intent.skip) {
        const persisted = await persistRateNotificationIntent(session, req, intent);
        campaignId = persisted.campaignId ?? null;
      }
    }
    return rate.toObject();
  });
  if (campaignId) {
    await finalizeRateNotificationAfterCommit(campaignId, tenant._id).catch((error) =>
      logger.warn({ err: error?.message, tenantId: tenant._id }, "Auto rates: scheme rate push not queued"),
    );
  }
  return { status: "APPLIED", ratePerGramPaise: ratePaise, rateId: created._id, notified: Boolean(campaignId) };
}

async function applyEcommerceRates({ tenant, settings, board, now, respectInterval }) {
  const section = settings.ecommerce;
  if (!section.enabled) return { status: "OFF", purities: {} };
  try {
    assertEcommerceCatalogWrite(tenant);
  } catch {
    return { status: "STORE_NOT_AVAILABLE", purities: {} };
  }
  const dayStart = istDayStart(now);
  const source = sourceOf(board);
  const purities = {};
  let notifyDone = false;
  const notifyAllowed = section.notify && !(board.source === "NEBULA" && await alreadyAutoToday({
    tenantId: tenant._id, source, now, kind: "ecommerce",
  }));
  const ordered = [...section.purities].sort((a, b) =>
    a === ECOMMERCE_NOTIFY_PURITY ? -1 : b === ECOMMERCE_NOTIFY_PURITY ? 1 : 0,
  );
  for (const purity of ordered) {
    const boardRupees = boardRupeesFor(board, purity);
    const ratePaise = adjustedRatePaise(boardRupees, section.adjustment);
    if (ratePaise == null) {
      purities[purity] = { status: "NO_BOARD_RATE" };
      continue;
    }
    const marketPaise = boardRupees * 100;
    const latest = await EcommerceGoldRate.findOne({
      tenantId: tenant._id,
      purity,
      effectiveAt: { $lte: now },
      createdAt: { $gte: dayStart },
    })
      .sort({ createdAt: -1 })
      .lean();
    if (latest && !isAutoRateSource(latest.source)) {
      purities[purity] = { status: "MANUAL_RATE_PRESENT" };
      continue;
    }
    if (respectInterval && latest && isAutoRateSource(latest.source) && !intervalDue(section.interval, latest.createdAt, now)) {
      purities[purity] = { status: "INTERVAL_WAIT", ratePerGramPaise: latest.ratePerGramPaise };
      continue;
    }
    if (latest && latest.ratePerGramPaise === ratePaise && latest.marketRatePerGramPaise === marketPaise) {
      purities[purity] = { status: "UNCHANGED", ratePerGramPaise: ratePaise };
      continue;
    }
    const req = systemReq(tenant._id);
    let campaignId = null;
    const row = await withTransaction(async (session) => {
      const created = (
        await EcommerceGoldRate.create(
          [
            {
              _id: createId("egrt"),
              tenantId: tenant._id,
              purity,
              ratePerGramPaise: ratePaise,
              marketRatePerGramPaise: marketPaise,
              effectiveAt: now,
              source,
              enteredBy: "auto-rates",
              createdAt: now,
              updatedAt: now,
            },
          ],
          { session },
        )
      )[0];
      await writeAudit({
        req,
        action: "ECOMMERCE_GOLD_RATE_SET",
        entityType: AuditEntityType.ECOMMERCE_GOLD_RATE,
        entityId: created._id,
        after: created.toObject(),
        metadata: { source, boardRateDate: board.rateDate, city: board.city ?? null },
        actorType: "SYSTEM",
        session,
      });
      if (notifyAllowed && !notifyDone) {
        const intent = buildEcommerceGoldRateNotificationIntent(req, created.toObject(), { effectiveTiming: "NOW" });
        if (!intent.skip) {
          const persisted = await persistRateNotificationIntent(session, req, intent);
          campaignId = persisted.campaignId ?? null;
        }
      }
      return created.toObject();
    });
    if (campaignId) {
      notifyDone = true;
      await finalizeRateNotificationAfterCommit(campaignId, tenant._id).catch((error) =>
        logger.warn({ err: error?.message, tenantId: tenant._id }, "Auto rates: store rate push not queued"),
      );
    }
    purities[purity] = { status: "APPLIED", ratePerGramPaise: ratePaise, rateId: row._id, notified: Boolean(campaignId) };
  }
  return { status: "DONE", purities };
}

async function applyDigitalMetalsRate({ tenant, settings, board, now, respectInterval }) {
  const section = settings.digitalMetals;
  if (!section.enabled) return { status: "OFF" };
  const access = presentDigitalMetalsAccessState(tenant);
  if (!access.planEntitled || !access.enabled) return { status: "DIGITAL_METALS_NOT_AVAILABLE" };
  const boardRupees = boardRupeesFor(board, "24K");
  const buyPaise = adjustedRatePaise(boardRupees, section.buyAdjustment);
  const sellPaise = adjustedRatePaise(boardRupees, section.sellAdjustment);
  if (buyPaise == null || sellPaise == null) return { status: "NO_BOARD_RATE" };
  if (sellPaise > buyPaise) return { status: "SELL_RATE_ABOVE_BUY" };

  const latest = await DigitalMetalRateVersion.findOne({
    tenantId: tenant._id,
    metal: DIGITAL_GOLD.metal,
    finenessPpm: DIGITAL_GOLD.finenessPpm,
  })
    .sort({ sequence: -1 })
    .lean();
  if (latest && !isAutoRateSource(latest.source) && istYmd(latest.publishedAt ?? latest.createdAt) === istYmd(now)) {
    return { status: "MANUAL_RATE_PRESENT" };
  }
  if (respectInterval && latest && isAutoRateSource(latest.source) && !intervalDue(section.interval, latest.publishedAt ?? latest.createdAt, now)) {
    return { status: "INTERVAL_WAIT" };
  }
  if (
    latest
    && latest.customerBuyRatePerGramPaise === buyPaise
    && latest.customerSellRatePerGramPaise === sellPaise
  ) {
    return { status: "UNCHANGED", customerBuyRatePerGramPaise: buyPaise, customerSellRatePerGramPaise: sellPaise };
  }

  const req = systemReq(tenant._id);
  const created = await withTransaction(async (session) => {
    const last = await DigitalMetalRateVersion.findOne({
      tenantId: tenant._id,
      metal: DIGITAL_GOLD.metal,
      finenessPpm: DIGITAL_GOLD.finenessPpm,
    })
      .sort({ sequence: -1 })
      .session(session)
      .lean();
    const row = (
      await DigitalMetalRateVersion.create(
        [
          {
            _id: createId("dmrv"),
            tenantId: tenant._id,
            metal: DIGITAL_GOLD.metal,
            finenessPpm: DIGITAL_GOLD.finenessPpm,
            customerBuyRatePerGramPaise: buyPaise,
            customerSellRatePerGramPaise: sellPaise,
            effectiveAt: now,
            publishedAt: now,
            sequence: (last?.sequence ?? 0) + 1,
            source: NEBULA_AUTO_SOURCE,
            enteredBy: "auto-rates",
          },
        ],
        { session },
      )
    )[0];
    await writeAudit({
      req,
      action: "DIGITAL_METALS_RATE_PUBLISHED",
      entityType: AuditEntityType.TENANT,
      entityId: row._id,
      after: row.toObject(),
      metadata: { source: NEBULA_AUTO_SOURCE, boardRateDate: board.rateDate, city: board.city ?? null },
      actorType: "SYSTEM",
      session,
    });
    return row.toObject();
  });
  return {
    status: "APPLIED",
    customerBuyRatePerGramPaise: buyPaise,
    customerSellRatePerGramPaise: sellPaise,
    rateId: created._id,
  };
}

function sectionWantsSource(section, source) {
  return Boolean(section?.enabled) && (section.source ?? "AKGSMA") === source;
}

/** Apply today's board to one tenant (used by the scheduler and right after a tenant switches auto on). */
export async function applyAutoRatesForTenant(tenantInput, { board, now = new Date(), source, respectInterval = false } = {}) {
  const tenant = typeof tenantInput === "string"
    ? await Tenant.findById(tenantInput).lean()
    : tenantInput;
  if (!tenant) {
    return {
      scheme: { status: "TENANT_NOT_FOUND" },
      ecommerce: { status: "TENANT_NOT_FOUND" },
      digitalMetals: { status: "TENANT_NOT_FOUND" },
    };
  }
  const settings = autoRateSettingsOf(tenant);
  const wantAkgsma = !source || source === "AKGSMA";
  const wantNebula = !source || source === "NEBULA";
  const result = {
    scheme: { status: "OFF" },
    ecommerce: { status: "OFF" },
    digitalMetals: { status: "OFF" },
  };

  if (wantAkgsma && (sectionWantsSource(settings.scheme, "AKGSMA") || sectionWantsSource(settings.ecommerce, "AKGSMA"))) {
    const live = board?.source === "NEBULA" ? await currentBoard({ now }) : (board ?? (await currentBoard({ now })));
    const usable = boardUsability(live, now);
    if (!usable.usable) {
      if (sectionWantsSource(settings.scheme, "AKGSMA")) result.scheme = { status: usable.reason };
      if (sectionWantsSource(settings.ecommerce, "AKGSMA")) result.ecommerce = { status: usable.reason };
    } else {
      if (sectionWantsSource(settings.scheme, "AKGSMA")) {
        try {
          result.scheme = await applySchemeRate({ tenant, settings, board: live, now, respectInterval: false });
        } catch (error) {
          logger.error({ err: error?.message, tenantId: tenant._id }, "Auto rates: scheme rate failed");
          result.scheme = { status: "FAILED" };
        }
      }
      if (sectionWantsSource(settings.ecommerce, "AKGSMA")) {
        try {
          result.ecommerce = await applyEcommerceRates({ tenant, settings, board: live, now, respectInterval: false });
        } catch (error) {
          logger.error({ err: error?.message, tenantId: tenant._id }, "Auto rates: store rates failed");
          result.ecommerce = { status: "FAILED", purities: {} };
        }
      }
    }
  }

  const nebulaNeeded = wantNebula && (
    sectionWantsSource(settings.scheme, "NEBULA")
    || sectionWantsSource(settings.ecommerce, "NEBULA")
    || settings.digitalMetals.enabled
  );
  if (nebulaNeeded) {
    const live = board?.source === "NEBULA"
      ? board
      : await currentNebulaBoard(settings.city, { now, maxAgeMs: respectInterval ? 9 * 60_000 : 0 });
    const usable = boardUsability(live, now);
    if (!usable.usable) {
      if (sectionWantsSource(settings.scheme, "NEBULA")) result.scheme = { status: usable.reason };
      if (sectionWantsSource(settings.ecommerce, "NEBULA")) result.ecommerce = { status: usable.reason };
      if (settings.digitalMetals.enabled) result.digitalMetals = { status: usable.reason };
    } else {
      if (sectionWantsSource(settings.scheme, "NEBULA")) {
        try {
          result.scheme = await applySchemeRate({ tenant, settings, board: live, now, respectInterval });
        } catch (error) {
          logger.error({ err: error?.message, tenantId: tenant._id }, "Auto rates: Nebula scheme rate failed");
          result.scheme = { status: "FAILED" };
        }
      }
      if (sectionWantsSource(settings.ecommerce, "NEBULA")) {
        try {
          result.ecommerce = await applyEcommerceRates({ tenant, settings, board: live, now, respectInterval });
        } catch (error) {
          logger.error({ err: error?.message, tenantId: tenant._id }, "Auto rates: Nebula store rates failed");
          result.ecommerce = { status: "FAILED", purities: {} };
        }
      }
      if (settings.digitalMetals.enabled) {
        try {
          result.digitalMetals = await applyDigitalMetalsRate({ tenant, settings, board: live, now, respectInterval });
        } catch (error) {
          logger.error({ err: error?.message, tenantId: tenant._id }, "Auto rates: Nebula digital metals rate failed");
          result.digitalMetals = { status: "FAILED" };
        }
      }
    }
  }

  return result;
}

function tenantUsesAkgsma(settings) {
  return sectionWantsSource(settings.scheme, "AKGSMA") || sectionWantsSource(settings.ecommerce, "AKGSMA");
}

function tenantUsesNebula(settings) {
  return sectionWantsSource(settings.scheme, "NEBULA")
    || sectionWantsSource(settings.ecommerce, "NEBULA")
    || settings.digitalMetals.enabled;
}

function countApplied(result) {
  const statuses = [
    result.scheme?.status,
    result.ecommerce?.status,
    result.digitalMetals?.status,
    ...Object.values(result.ecommerce?.purities ?? {}).map((p) => p.status),
  ];
  return {
    applied: statuses.includes("APPLIED"),
    failed: statuses.includes("FAILED"),
  };
}

/** Scheduler tick: fetch the AKGSMA board once, then update jewellers who still follow it. */
export async function runAutoRateSync({ now = new Date(), fetchImpl } = {}) {
  const board = await currentBoard({ now, fetchImpl });
  const usable = boardUsability(board, now);
  if (!usable.usable) {
    if (usable.reason === "BOARD_MOVE_UNUSUAL") {
      logger.error({ board: board?.rateDate }, "Auto rates: AKGSMA board moved more than 10% in a day, nothing applied");
    }
    return { skipped: usable.reason, checked: 0, applied: 0 };
  }
  const tenants = await Tenant.find({
    status: "ACTIVE",
    isDemo: { $ne: true },
    $or: [{ "settings.autoRates.scheme.enabled": true }, { "settings.autoRates.ecommerce.enabled": true }],
  }).lean();
  let applied = 0;
  let failed = 0;
  let checked = 0;
  for (const tenant of tenants) {
    const settings = autoRateSettingsOf(tenant);
    if (!tenantUsesAkgsma(settings)) continue;
    checked += 1;
    const result = await applyAutoRatesForTenant(tenant, { board, now, source: "AKGSMA" });
    const tally = countApplied(result);
    if (tally.applied) applied += 1;
    if (tally.failed) failed += 1;
  }
  return { rateDate: board.rateDate, checked, applied, failed };
}

/** Scheduler tick: fetch each needed Nebula city once, then apply on each tenant's interval. */
export async function runNebulaRateSync({ now = new Date(), fetchImpl } = {}) {
  if (!nebulaConfigured() && !fetchImpl) {
    return { skipped: "NEBULA_NOT_CONFIGURED", checked: 0, applied: 0 };
  }
  const tenants = await Tenant.find({
    status: "ACTIVE",
    isDemo: { $ne: true },
    $or: [
      { "settings.autoRates.scheme.enabled": true, "settings.autoRates.scheme.source": "NEBULA" },
      { "settings.autoRates.ecommerce.enabled": true, "settings.autoRates.ecommerce.source": "NEBULA" },
      { "settings.autoRates.digitalMetals.enabled": true },
    ],
  }).lean();
  const byCity = new Map();
  for (const tenant of tenants) {
    const settings = autoRateSettingsOf(tenant);
    if (!tenantUsesNebula(settings)) continue;
    const city = settings.city;
    if (!byCity.has(city)) byCity.set(city, []);
    byCity.get(city).push(tenant);
  }
  let applied = 0;
  let failed = 0;
  let checked = 0;
  for (const [city, group] of byCity) {
    const refreshed = await refreshNebulaCityRate(city, { now, fetchImpl, maxAgeMs: 9 * 60_000 });
    const usable = boardUsability(refreshed.board, now);
    if (!usable.usable) {
      if (usable.reason === "BOARD_MOVE_UNUSUAL") {
        logger.error({ city, board: refreshed.board?.rateDate }, "Auto rates: Nebula city rate moved more than 10% in a day, nothing applied");
      }
      continue;
    }
    for (const tenant of group) {
      checked += 1;
      const result = await applyAutoRatesForTenant(tenant, {
        board: refreshed.board,
        now,
        source: "NEBULA",
        respectInterval: true,
      });
      const tally = countApplied(result);
      if (tally.applied) applied += 1;
      if (tally.failed) failed += 1;
    }
  }
  return { checked, applied, failed, cities: [...byCity.keys()] };
}

function previewOf(board, section, purity) {
  const boardRupees = boardRupeesFor(board, purity);
  const ratePaise = adjustedRatePaise(boardRupees, section.adjustment);
  return {
    purity,
    boardPerGramRupees: boardRupees,
    ratePerGramPaise: ratePaise,
    ratePerGram: ratePaise == null ? null : moneyRef(ratePaise),
  };
}

function lastAutoDto(row) {
  if (!row) return null;
  return {
    ratePerGramPaise: row.ratePerGramPaise,
    marketRatePerGramPaise: row.marketRatePerGramPaise ?? null,
    appliedAt: row.createdAt,
    effectiveDate: row.effectiveDate ?? istYmd(new Date(row.effectiveAt)),
    source: row.source ?? null,
  };
}

function presentAkgsmaBoard(board, now) {
  if (!board) return null;
  const usable = boardUsability(board, now);
  return {
    source: "AKGSMA",
    rateDate: board.rateDate,
    fetchedAt: board.fetchedAt,
    gold22kPerGramRupees: board.gold22k?.perGramRupees ?? null,
    gold18kPerGramRupees: board.gold18k?.perGramRupees ?? null,
    gold24kPerGramRupees: null,
    isToday: board.rateDate === istYmd(now),
    usable: usable.usable,
    unusableReason: usable.reason,
  };
}

function presentNebulaBoard(board, now) {
  if (!board) return null;
  const usable = boardUsability(board, now);
  return {
    source: "NEBULA",
    city: board.city,
    rateDate: board.rateDate,
    fetchedAt: board.fetchedAt,
    gold24kPerGramRupees: board.gold24k?.perGramRupees ?? null,
    gold22kPerGramRupees: board.gold22k?.perGramRupees ?? null,
    gold18kPerGramRupees: board.gold18k?.perGramRupees ?? null,
    isToday: board.rateDate === istYmd(now),
    usable: usable.usable,
    unusableReason: usable.reason,
    stale: Boolean(board.stale),
  };
}

function boardForSection(settings, section, akgsma, nebula) {
  if (section === "digitalMetals") return nebula;
  return settings[section]?.source === "NEBULA" ? nebula : akgsma;
}

/** Everything the automatic-rate cards need. */
export async function describeAutoRates(tenantId, { now = new Date() } = {}) {
  const tenant = await Tenant.findById(tenantId).lean();
  const settings = autoRateSettingsOf(tenant);
  const [akgsmaBoard, nebulaBoard, cities] = await Promise.all([
    currentBoard({ now }),
    nebulaConfigured() || settings.scheme.source === "NEBULA" || settings.ecommerce.source === "NEBULA" || settings.digitalMetals.enabled
      ? currentNebulaBoard(settings.city, { now, maxAgeMs: 9 * 60_000 })
      : Promise.resolve(null),
    listNebulaCities().catch(() => [settings.city]),
  ]);
  const schemeBoard = boardForSection(settings, "scheme", akgsmaBoard, nebulaBoard);
  const storeBoard = boardForSection(settings, "ecommerce", akgsmaBoard, nebulaBoard);
  const [schemeLast, store18, store22, store24, digitalLast] = await Promise.all([
    GoldRate.findOne({ tenantId, branchId: null, source: { $in: [AUTO_RATE_SOURCE, NEBULA_AUTO_SOURCE] } }).sort({ createdAt: -1 }).lean(),
    EcommerceGoldRate.findOne({ tenantId, purity: "18K", source: { $in: [AUTO_RATE_SOURCE, NEBULA_AUTO_SOURCE] } }).sort({ createdAt: -1 }).lean(),
    EcommerceGoldRate.findOne({ tenantId, purity: "22K", source: { $in: [AUTO_RATE_SOURCE, NEBULA_AUTO_SOURCE] } }).sort({ createdAt: -1 }).lean(),
    EcommerceGoldRate.findOne({ tenantId, purity: "24K", source: NEBULA_AUTO_SOURCE }).sort({ createdAt: -1 }).lean(),
    DigitalMetalRateVersion.findOne({
      tenantId, metal: DIGITAL_GOLD.metal, finenessPpm: DIGITAL_GOLD.finenessPpm, source: NEBULA_AUTO_SOURCE,
    }).sort({ sequence: -1 }).lean(),
  ]);
  const schemePresented = schemeBoard?.source === "NEBULA" ? presentNebulaBoard(schemeBoard, now) : presentAkgsmaBoard(schemeBoard, now);
  return {
    settings,
    cities,
    nebulaConfigured: nebulaConfigured(),
    board: schemePresented,
    boards: {
      akgsma: presentAkgsmaBoard(akgsmaBoard, now),
      nebula: presentNebulaBoard(nebulaBoard, now),
    },
    preview: {
      scheme: schemeBoard ? previewOf(schemeBoard, settings.scheme, "22K") : null,
      ecommerce: storeBoard ? settings.ecommerce.purities.map((purity) => previewOf(storeBoard, settings.ecommerce, purity)) : [],
      digitalMetals: nebulaBoard
        ? {
            gold24kPerGramRupees: boardRupeesFor(nebulaBoard, "24K"),
            buyRatePerGramPaise: adjustedRatePaise(boardRupeesFor(nebulaBoard, "24K"), settings.digitalMetals.buyAdjustment),
            sellRatePerGramPaise: adjustedRatePaise(boardRupeesFor(nebulaBoard, "24K"), settings.digitalMetals.sellAdjustment),
          }
        : null,
    },
    lastAuto: {
      scheme: lastAutoDto(schemeLast),
      ecommerce: { "18K": lastAutoDto(store18), "22K": lastAutoDto(store22), "24K": lastAutoDto(store24) },
      digitalMetals: digitalLast
        ? {
            customerBuyRatePerGramPaise: digitalLast.customerBuyRatePerGramPaise,
            customerSellRatePerGramPaise: digitalLast.customerSellRatePerGramPaise,
            appliedAt: digitalLast.publishedAt ?? digitalLast.createdAt,
          }
        : null,
    },
    unsupported: { ecommerce: settings.ecommerce.source === "NEBULA" ? [] : ["24K"] },
  };
}

export async function describeDigitalMetalsAutoRates(tenantId, opts = {}) {
  return describeAutoRates(tenantId, opts);
}

async function resolveCity(bodyCity, tenant) {
  if (bodyCity == null || bodyCity === "") return autoRateSettingsOf(tenant).city;
  const { assertNebulaCity } = await import("./nebula-metals.service.js");
  const { canonicalNebulaCity } = await import("../lib/nebula-metals.js");
  const canonical = canonicalNebulaCity(bodyCity);
  if (!nebulaConfigured()) return canonical;
  const match = await assertNebulaCity(canonical);
  if (!match) throw errors.validation([{ path: "city", message: "Pick a city from the Nebula list." }]);
  return match;
}

function adjustmentDoc(bodyAdjustment) {
  return {
    type: bodyAdjustment?.type ?? "NONE",
    bps: bodyAdjustment?.type === "PERCENT" ? bodyAdjustment.bps : 0,
    paisePerGram: bodyAdjustment?.type === "PER_GRAM" ? bodyAdjustment.paisePerGram : 0,
  };
}

/** Save one section's settings. Section is "scheme" or "ecommerce"; the caller already checked permission. */
export async function saveAutoRateSection(req, section, body) {
  const tenantId = req.auth.tenantId;
  const tenant = await Tenant.findById(tenantId).select("settings").lean();
  const before = autoRateSettingsOf(tenant);
  const source = body.source ?? before[section].source ?? "AKGSMA";
  const next = {
    enabled: Boolean(body.enabled),
    notify: Boolean(body.notify),
    source,
    interval: body.interval ?? before[section].interval,
    adjustment: adjustmentDoc(body.adjustment),
    ...(section === "ecommerce" ? { purities: body.purities } : {}),
  };
  const city = await resolveCity(body.city, tenant);
  await Tenant.updateOne(
    { _id: tenantId },
    {
      $set: {
        [`settings.autoRates.${section}`]: next,
        "settings.autoRates.city": city,
        "settings.autoRates.updatedAt": new Date(),
        "settings.autoRates.updatedBy": req.auth.id,
      },
    },
  );
  await writeAudit({
    req,
    action: "AUTO_RATE_SETTINGS_UPDATED",
    entityType: AuditEntityType.TENANT,
    entityId: tenantId,
    before: { [section]: before[section], city: before.city },
    after: { [section]: next, city },
  });
  return next;
}

export async function saveDigitalMetalsAutoRates(req, body) {
  const tenantId = req.auth.tenantId;
  const tenant = await Tenant.findById(tenantId).select("settings").lean();
  const before = autoRateSettingsOf(tenant);
  const next = {
    enabled: Boolean(body.enabled),
    interval: body.interval ?? before.digitalMetals.interval,
    buyAdjustment: adjustmentDoc(body.buyAdjustment),
    sellAdjustment: adjustmentDoc(body.sellAdjustment),
  };
  const city = await resolveCity(body.city, tenant);
  await Tenant.updateOne(
    { _id: tenantId },
    {
      $set: {
        "settings.autoRates.digitalMetals": next,
        "settings.autoRates.city": city,
        "settings.autoRates.updatedAt": new Date(),
        "settings.autoRates.updatedBy": req.auth.id,
      },
    },
  );
  await writeAudit({
    req,
    action: "AUTO_RATE_SETTINGS_UPDATED",
    entityType: AuditEntityType.TENANT,
    entityId: tenantId,
    before: { digitalMetals: before.digitalMetals, city: before.city },
    after: { digitalMetals: next, city },
  });
  return next;
}
