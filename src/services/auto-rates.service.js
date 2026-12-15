/**
 * Keep opted-in jewellers' scheme (22K) and store (18K / 22K) rates in step with the AKGSMA board.
 *
 * - One board fetch serves every tenant (refreshAkgsmaBoard keeps the daily reading).
 * - A rate is written only when the board is dated today in India.
 * - A rate staff typed in today always wins; auto never overwrites it.
 * - Rates are written through the same tables staff use, with source "AKGSMA_AUTO".
 */
import { logger } from "../config/logger.js";
import { AuditEntityType } from "../constants/enums.js";
import { assertEcommerceCatalogWrite } from "../lib/ecommerce-access.js";
import {
  AUTO_RATE_SOURCE,
  adjustedRatePaise,
  autoRateSettingsOf,
  boardRupeesFor,
  isAutoRateSource,
  istDayStart,
  istYmd,
} from "../lib/auto-rates.js";
import { createId } from "../lib/ids.js";
import { moneyRef } from "../lib/money.js";
import { withTransaction } from "../lib/transaction.js";
import { EcommerceGoldRate, GoldRate, Tenant } from "../models/index.js";
import { writeAudit } from "./audit.service.js";
import { refreshAkgsmaBoard } from "./aira-gold.service.js";
import {
  buildEcommerceGoldRateNotificationIntent,
  buildSchemeGoldRateNotificationIntent,
  finalizeRateNotificationAfterCommit,
  persistRateNotificationIntent,
} from "./gold-rate-notification.service.js";

/** A board that jumps more than this in a day is more likely a misread than a market move. */
const MAX_BOARD_DAILY_MOVE = 0.1;
const ECOMMERCE_NOTIFY_PURITY = "22K";

function systemReq(tenantId) {
  return {
    auth: { id: "auto-rates", tenantId, type: "SYSTEM" },
    headers: {},
    ip: "auto-rates",
    scope: {},
  };
}

/** Today's board, or why it cannot be used yet. */
export function boardUsability(board, now = new Date()) {
  if (!board) return { usable: false, reason: "BOARD_UNAVAILABLE" };
  if (board.rateDate !== istYmd(now)) return { usable: false, reason: "BOARD_NOT_TODAY" };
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

async function applySchemeRate({ tenant, settings, board, now }) {
  const section = settings.scheme;
  if (!section.enabled) return { status: "OFF" };
  const boardRupees = boardRupeesFor(board, "22K");
  const ratePaise = adjustedRatePaise(boardRupees, section.adjustment);
  if (ratePaise == null) return { status: "NO_BOARD_RATE" };
  const marketPaise = boardRupees * 100;
  const today = istYmd(now);
  const latest = await GoldRate.findOne({
    tenantId: tenant._id,
    branchId: null,
    purity: "22K",
    effectiveDate: today,
  })
    .sort({ createdAt: -1 })
    .lean();
  if (latest && !isAutoRateSource(latest.source)) return { status: "MANUAL_RATE_PRESENT" };
  if (latest && latest.ratePerGramPaise === ratePaise && latest.marketRatePerGramPaise === marketPaise) {
    return { status: "UNCHANGED", ratePerGramPaise: ratePaise };
  }

  const req = systemReq(tenant._id);
  let campaignId = null;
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
            source: AUTO_RATE_SOURCE,
            enteredBy: "auto-rates",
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
      metadata: { source: AUTO_RATE_SOURCE, boardRateDate: board.rateDate },
      actorType: "SYSTEM",
      session,
    });
    if (section.notify) {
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

async function applyEcommerceRates({ tenant, settings, board, now }) {
  const section = settings.ecommerce;
  if (!section.enabled) return { status: "OFF", purities: {} };
  try {
    assertEcommerceCatalogWrite(tenant);
  } catch {
    return { status: "STORE_NOT_AVAILABLE", purities: {} };
  }
  const dayStart = istDayStart(now);
  const purities = {};
  let notifyDone = false;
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
              source: AUTO_RATE_SOURCE,
              enteredBy: "auto-rates",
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
        metadata: { source: AUTO_RATE_SOURCE, boardRateDate: board.rateDate },
        actorType: "SYSTEM",
        session,
      });
      if (section.notify && !notifyDone) {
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

/** Apply today's board to one tenant (used by the scheduler and right after a tenant switches auto on). */
export async function applyAutoRatesForTenant(tenantInput, { board, now = new Date() } = {}) {
  const tenant = typeof tenantInput === "string"
    ? await Tenant.findById(tenantInput).lean()
    : tenantInput;
  if (!tenant) return { scheme: { status: "TENANT_NOT_FOUND" }, ecommerce: { status: "TENANT_NOT_FOUND" } };
  const settings = autoRateSettingsOf(tenant);
  if (!settings.scheme.enabled && !settings.ecommerce.enabled) {
    return { scheme: { status: "OFF" }, ecommerce: { status: "OFF" } };
  }
  const live = board ?? (await currentBoard({ now }));
  const usable = boardUsability(live, now);
  if (!usable.usable) {
    return { scheme: { status: usable.reason }, ecommerce: { status: usable.reason } };
  }
  const result = {};
  try {
    result.scheme = await applySchemeRate({ tenant, settings, board: live, now });
  } catch (error) {
    logger.error({ err: error?.message, tenantId: tenant._id }, "Auto rates: scheme rate failed");
    result.scheme = { status: "FAILED" };
  }
  try {
    result.ecommerce = await applyEcommerceRates({ tenant, settings, board: live, now });
  } catch (error) {
    logger.error({ err: error?.message, tenantId: tenant._id }, "Auto rates: store rates failed");
    result.ecommerce = { status: "FAILED", purities: {} };
  }
  return result;
}

/** Scheduler tick: fetch the board once, then update every opted-in jeweller that still needs today's rate. */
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
  for (const tenant of tenants) {
    const result = await applyAutoRatesForTenant(tenant, { board, now });
    const statuses = [result.scheme?.status, result.ecommerce?.status, ...Object.values(result.ecommerce?.purities ?? {}).map((p) => p.status)];
    if (statuses.includes("APPLIED")) applied += 1;
    if (statuses.includes("FAILED")) failed += 1;
  }
  return { rateDate: board.rateDate, checked: tenants.length, applied, failed };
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
  };
}

/** Everything the "Update from AKGSMA" card needs. */
export async function describeAutoRates(tenantId, { now = new Date() } = {}) {
  const tenant = await Tenant.findById(tenantId).lean();
  const settings = autoRateSettingsOf(tenant);
  const board = await currentBoard({ now });
  const usable = boardUsability(board, now);
  const [schemeLast, ...storeLast] = await Promise.all([
    GoldRate.findOne({ tenantId, branchId: null, source: AUTO_RATE_SOURCE }).sort({ createdAt: -1 }).lean(),
    ...["18K", "22K"].map((purity) =>
      EcommerceGoldRate.findOne({ tenantId, purity, source: AUTO_RATE_SOURCE }).sort({ createdAt: -1 }).lean(),
    ),
  ]);
  return {
    settings,
    board: board
      ? {
          source: "AKGSMA",
          rateDate: board.rateDate,
          fetchedAt: board.fetchedAt,
          gold22kPerGramRupees: board.gold22k?.perGramRupees ?? null,
          gold18kPerGramRupees: board.gold18k?.perGramRupees ?? null,
          isToday: board.rateDate === istYmd(now),
          usable: usable.usable,
          unusableReason: usable.reason,
        }
      : null,
    preview: {
      scheme: board ? previewOf(board, settings.scheme, "22K") : null,
      ecommerce: board ? settings.ecommerce.purities.map((purity) => previewOf(board, settings.ecommerce, purity)) : [],
    },
    lastAuto: {
      scheme: lastAutoDto(schemeLast),
      ecommerce: { "18K": lastAutoDto(storeLast[0]), "22K": lastAutoDto(storeLast[1]) },
    },
    unsupported: { ecommerce: ["24K"] },
  };
}

/** Save one section's settings. Section is "scheme" or "ecommerce"; the caller already checked permission. */
export async function saveAutoRateSection(req, section, body) {
  const tenantId = req.auth.tenantId;
  const before = autoRateSettingsOf(await Tenant.findById(tenantId).select("settings").lean());
  const next = {
    enabled: Boolean(body.enabled),
    notify: Boolean(body.notify),
    adjustment: {
      type: body.adjustment?.type ?? "NONE",
      bps: body.adjustment?.type === "PERCENT" ? body.adjustment.bps : 0,
      paisePerGram: body.adjustment?.type === "PER_GRAM" ? body.adjustment.paisePerGram : 0,
    },
    ...(section === "ecommerce" ? { purities: body.purities } : {}),
  };
  await Tenant.updateOne(
    { _id: tenantId },
    {
      $set: {
        [`settings.autoRates.${section}`]: next,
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
    before: { [section]: before[section] },
    after: { [section]: next },
  });
  return next;
}
