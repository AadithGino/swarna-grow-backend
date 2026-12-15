/**
 * Gold Lease (custom module, EVO LUXE).
 *
 * A lease locks part of a customer's digital gold for a fixed term using a wallet reservation with
 * purpose "LEASE". The gold never leaves the wallet, so sell / redemption automatically see less
 * available gold. A bonus schedule is fixed at start; staff credit each line manually ("Lease return
 * credit"), which adds new, unlocked gold to the same wallet at that day's buy rate. No payment,
 * invoice, GST or cash entry is ever created by this module.
 *
 * Money is integer paise; gold is integer µg; dates are IST calendar dates ("YYYY-MM-DD").
 * Every state change runs inside one MongoDB transaction and uses a conditional update as its
 * guard, so concurrent requests can never double-lock, double-release or double-credit.
 */
import { AppError, errors } from "../lib/app-error.js";
import { AuditActorType, AuditEntityType, MessageType } from "../constants/enums.js";
import { ROLE_SCOPE } from "../constants/permissions.js";
import { createId } from "../lib/ids.js";
import { withTransaction } from "../lib/transaction.js";
import { today as istToday } from "../lib/date.js";
import { moneyRef } from "../lib/money.js";
import { MAX_QUANTITY_UG } from "../lib/digital-metals-quote-engine.js";
import { isPlanFeatureEnabled } from "../lib/feature-entitlements.js";
import { presentDigitalMetalsAccessState } from "../lib/digital-metals-access.js";
import { assertQuoteAssetReadiness, resolveAssetReadiness } from "../lib/digital-metals-readiness.js";
import { attachSubscriptionCatalogPlan } from "../lib/subscription-plan-for-tenant.js";
import { deliverDigitalMetalCustomerPushNotice } from "../lib/digital-metals-inbox-notify.js";
import { tenantCodeToCustomerSlug } from "../lib/digital-metals-customer-notice.js";
import { logger } from "../config/logger.js";
import { alertGoldLeaseStarted } from "./staff-notifications/staff-alerts.js";
import {
  LEASE_LINE_STATUS,
  bonusPaiseToUg,
  buildLeaseSchedule,
  daysBetween,
  leaseValuePaise,
  monthsElapsed,
  parseCalendarDate,
  planEarlyClose,
} from "../lib/gold-lease-schedule.js";
import {
  Customer,
  DigitalMetalJournal,
  DigitalMetalReservation,
  DigitalMetalWallet,
  GoldLease,
  GoldLeaseScheduleLine,
  GoldLeaseSettings,
  Tenant,
} from "../models/index.js";
import {
  availableUg,
  creditWalletFromLeaseReturn,
  releaseReservation,
  reserveWalletQuantity,
} from "./digital-metals-ledger.service.js";
import { latestEffectiveRate, latestSettings, loadNextFutureRate } from "./digital-metals-phase2.service.js";
import { assertTenantOwnsCustomerScope } from "./digital-metals.service.js";
import { assertCustomerCanPlaceSell, assertCustomerCanPlaceSellInSession } from "./digital-metals-risk-hold.service.js";
import { nextSequence } from "./sequence.service.js";
import { writeAudit } from "./audit.service.js";

export const GOLD_LEASE_PLAN_FEATURE = "goldLease";
export const LEASE_METAL = "GOLD";
export const LEASE_FINENESS_PPM = 999_000;
const UG_GRANULARITY = 1_000; // leases are taken in whole milligrams
const MAX_LIST_LIMIT = 100;

export const DEFAULT_GOLD_LEASE_SETTINGS = Object.freeze({
  termMonths: 11,
  minQuantityUg: 10_000_000,
  monthlyBps: 150,
  payAccruedOnEarlyClose: true,
  customerSelfServe: true,
  termsText: "",
  termsVersion: "GL-1",
  version: 0,
});

/* ───────────────────────────── helpers ───────────────────────────── */

function todayIst() {
  return istToday();
}

async function loadTenant(req) {
  if (req.tenant) return req.tenant;
  const tenant = await Tenant.findById(req.auth.tenantId).lean();
  if (!tenant) throw errors.notFound("Tenant");
  return attachSubscriptionCatalogPlan(tenant);
}

export function goldLeaseEntitled(tenant) {
  return isPlanFeatureEnabled(tenant, GOLD_LEASE_PLAN_FEATURE)
    && presentDigitalMetalsAccessState(tenant).planEntitled === true;
}

/** New leases need the plan feature AND live digital-metals trading (not paused / disabled). */
function assertCanStartLeases(tenant) {
  if (!goldLeaseEntitled(tenant)) {
    throw new AppError("GOLD_LEASE_DISABLED", "Gold Lease is not available for this jeweller.", 403);
  }
  const access = presentDigitalMetalsAccessState(tenant);
  if (!access.active) {
    throw new AppError(
      access.paused ? "DIGITAL_METALS_PAUSED" : "DIGITAL_METALS_DISABLED",
      access.paused ? "Digital gold trading is paused. Try again later." : "Digital gold is not available.",
      403,
    );
  }
}

export function formatGrams(ug) {
  const n = Number(ug ?? 0);
  const whole = Math.trunc(n / 1_000_000);
  const fraction = Math.trunc(Math.abs(n % 1_000_000) / 1_000);
  return `${whole}.${String(fraction).padStart(3, "0")} g`;
}

function bpsToPercentString(bps) {
  const whole = Math.trunc(bps / 100);
  const frac = String(bps % 100).padStart(2, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : String(whole);
}

function isBranchScoped(req) {
  return (ROLE_SCOPE[req.auth?.role] ?? "BRANCH") === "BRANCH";
}

function scopeBranchId(req) {
  return req.scope?.branchId ?? req.auth?.branchId ?? null;
}

function actorType(req) {
  return req.auth?.type === "CUSTOMER" ? "CUSTOMER" : "USER";
}

function assertQuantityUg(quantityUg, minQuantityUg) {
  if (!Number.isSafeInteger(quantityUg) || quantityUg <= 0 || quantityUg > MAX_QUANTITY_UG) {
    throw new AppError("INVALID_QUANTITY", "Enter a valid gold quantity.", 422);
  }
  if (quantityUg % UG_GRANULARITY !== 0) {
    throw new AppError("INVALID_QUANTITY", "Gold quantity can have at most 3 decimal places (milligrams).", 422);
  }
  if (quantityUg < minQuantityUg) {
    throw new AppError(
      "LEASE_BELOW_MINIMUM",
      `Minimum lease is ${formatGrams(minQuantityUg)}.`,
      422,
      { minQuantityUg: String(minQuantityUg) },
    );
  }
}

function parseQuantityUg(raw) {
  if (typeof raw === "number" && Number.isSafeInteger(raw)) return raw;
  if (typeof raw === "string" && /^\d{1,13}$/.test(raw)) return Number(raw);
  throw new AppError("INVALID_QUANTITY", "quantityUg must be a whole number of micrograms.", 422);
}

async function loadSettings(tenantId, session = null) {
  const row = await GoldLeaseSettings.findOne({ tenantId }).session(session).lean();
  return row ? { ...DEFAULT_GOLD_LEASE_SETTINGS, ...row } : { ...DEFAULT_GOLD_LEASE_SETTINGS };
}

function settingsDto(settings) {
  return {
    termMonths: settings.termMonths,
    minQuantityUg: String(settings.minQuantityUg),
    minQuantityDisplay: formatGrams(settings.minQuantityUg),
    monthlyBps: settings.monthlyBps,
    monthlyPercent: bpsToPercentString(settings.monthlyBps),
    payAccruedOnEarlyClose: settings.payAccruedOnEarlyClose,
    customerSelfServe: settings.customerSelfServe,
    terms: { version: settings.termsVersion, text: settings.termsText ?? "" },
    version: settings.version,
  };
}

/** Current buy rate for leased gold; refuses missing, future or stale rates. */
async function loadReadyBuyRate(tenantId) {
  const [rate, assetSettings, futureRate] = await Promise.all([
    latestEffectiveRate(tenantId, LEASE_METAL, LEASE_FINENESS_PPM),
    latestSettings(tenantId, LEASE_METAL, LEASE_FINENESS_PPM),
    loadNextFutureRate(tenantId, LEASE_METAL, LEASE_FINENESS_PPM),
  ]);
  assertQuoteAssetReadiness(
    resolveAssetReadiness({
      settings: assetSettings,
      effectiveRate: rate,
      futureRate,
      metal: LEASE_METAL,
      finenessPpm: LEASE_FINENESS_PPM,
    }),
  );
  if (!rate || !Number.isSafeInteger(rate.customerBuyRatePerGramPaise) || rate.customerBuyRatePerGramPaise <= 0) {
    throw new AppError("RATE_MISSING", "No buy rate is published for gold.", 422);
  }
  return rate;
}

async function loadCustomerForAdmin(req, customerId) {
  const customer = await Customer.findOne({ _id: customerId, tenantId: req.auth.tenantId }).lean();
  if (!customer) throw errors.notFound("Customer");
  assertTenantOwnsCustomerScope(req, customer);
  return customer;
}

async function loadSelfCustomer(req) {
  const customer = await Customer.findOne({ _id: req.auth.id, tenantId: req.auth.tenantId }).lean();
  if (!customer) throw errors.notFound("Customer");
  return customer;
}

function assertCustomerActive(customer) {
  if (customer.status && customer.status !== "ACTIVE") {
    throw new AppError(
      "CUSTOMER_NOT_ACTIVE",
      "This customer account is blocked or inactive.",
      422,
    );
  }
}

async function loadWallet(tenantId, customerId, session = null) {
  return DigitalMetalWallet.findOne({
    tenantId,
    customerId,
    metal: LEASE_METAL,
    finenessPpm: LEASE_FINENESS_PPM,
  }).session(session).lean();
}

function scheduleLineDto(line) {
  return {
    id: line._id ?? null,
    seq: line.seq,
    kind: line.kind,
    periodStart: line.periodStart,
    periodEnd: line.periodEnd,
    dueDate: line.dueDate,
    stubDays: line.stubDays ?? 0,
    amount: moneyRef(line.amountPaise),
    status: line.status ?? LEASE_LINE_STATUS.SCHEDULED,
    creditedAt: line.creditedAt ?? null,
    creditedUg: line.creditedUg != null ? String(line.creditedUg) : null,
    creditedDisplay: line.creditedUg != null ? formatGrams(line.creditedUg) : null,
    creditRatePerGram: line.creditRatePerGramPaise ? moneyRef(line.creditRatePerGramPaise) : null,
    remarks: line.remarks ?? "",
    cancelledAt: line.cancelledAt ?? null,
  };
}

function leaseSummaryDto(lease, lines, today) {
  const live = (lines ?? []).filter((l) => l.status !== LEASE_LINE_STATUS.CANCELLED);
  const next = live
    .filter((l) => l.status === LEASE_LINE_STATUS.SCHEDULED)
    .sort((a, b) => parseCalendarDate(a.dueDate) - parseCalendarDate(b.dueDate) || a.seq - b.seq)[0] ?? null;
  const dueUnpaid = live.filter(
    (l) => l.status === LEASE_LINE_STATUS.SCHEDULED && parseCalendarDate(l.dueDate) <= parseCalendarDate(today),
  );
  const elapsed = monthsElapsed(lease.startDate, today, lease.termMonths);
  const endedOn = lease.status === "CLOSED_EARLY" ? lease.closeDate : lease.maturityDate;
  const pendingPaise = Math.max(0, (lease.scheduledPaise ?? 0) - (lease.creditedPaise ?? 0));
  return {
    id: lease._id,
    leaseNumber: lease.leaseNumber,
    status: lease.status,
    customerId: lease.customerId,
    branchId: lease.branchId ?? null,
    metal: lease.metal,
    finenessPpm: lease.finenessPpm,
    quantityUg: String(lease.quantityUg),
    quantityDisplay: formatGrams(lease.quantityUg),
    leaseValue: moneyRef(lease.valuePaise),
    buyRatePerGram: moneyRef(lease.buyRatePerGramPaise),
    monthlyBonus: moneyRef(lease.monthlyBonusPaise),
    monthlyPercent: bpsToPercentString(lease.monthlyBps),
    termMonths: lease.termMonths,
    startDate: lease.startDate,
    maturityDate: lease.maturityDate,
    daysToMaturity: lease.status === "ACTIVE" ? Math.max(0, daysBetween(today, lease.maturityDate)) : 0,
    progress: {
      monthsElapsed: lease.status === "ACTIVE" ? elapsed : lease.termMonths,
      termMonths: lease.termMonths,
      percent: lease.status === "ACTIVE"
        ? Math.min(100, Math.max(0, Math.floor((daysBetween(lease.startDate, today) * 100) / Math.max(1, daysBetween(lease.startDate, lease.maturityDate)))))
        : 100,
    },
    bonusScheduled: moneyRef(lease.scheduledPaise ?? 0),
    bonusCredited: moneyRef(lease.creditedPaise ?? 0),
    bonusCreditedUg: String(lease.creditedUg ?? 0),
    bonusCreditedDisplay: formatGrams(lease.creditedUg ?? 0),
    bonusPending: moneyRef(pendingPaise),
    dueUnpaidCount: dueUnpaid.length,
    nextReturn: next ? { lineId: next._id ?? null, dueDate: next.dueDate, amount: moneyRef(next.amountPaise) } : null,
    channel: lease.channel,
    canCloseEarly: lease.status === "ACTIVE" && parseCalendarDate(today) < parseCalendarDate(lease.maturityDate),
    endedOn: lease.status === "ACTIVE" ? null : endedOn,
    closedAt: lease.closedAt ?? null,
    closeReason: lease.closeReason ?? "",
    releasedAt: lease.releasedAt ?? null,
    remarks: lease.remarks ?? "",
    createdAt: lease.createdAt ?? null,
  };
}

function leaseDetailDto(lease, lines, today) {
  const sorted = [...(lines ?? [])].sort((a, b) => a.seq - b.seq);
  return { ...leaseSummaryDto(lease, sorted, today), schedule: sorted.map(scheduleLineDto) };
}

async function linesByLease(tenantId, leaseIds, session = null) {
  if (!leaseIds.length) return new Map();
  const rows = await GoldLeaseScheduleLine.find({ tenantId, leaseId: { $in: leaseIds } })
    .sort({ seq: 1 })
    .session(session)
    .lean();
  const map = new Map();
  for (const row of rows) {
    if (!map.has(row.leaseId)) map.set(row.leaseId, []);
    map.get(row.leaseId).push(row);
  }
  return map;
}

function systemReq(tenantId, branchId = null) {
  return {
    auth: { id: "gold-lease-system", tenantId, type: "SYSTEM" },
    scope: { tenantId, branchId },
    headers: {},
    ip: "worker",
    traceId: null,
  };
}

function leaseDeepLink(tenantCode, leaseId) {
  const slug = tenantCodeToCustomerSlug(tenantCode);
  return `/customer/${slug}/digital-metals/lease/${leaseId}`;
}

/** Best-effort push after commit. Never throws: the money operation already succeeded. */
async function notifyCustomer(lease, kind, { title, body, transition = null }) {
  try {
    const tenant = await Tenant.findById(lease.tenantId).select("code").lean();
    const typeByKind = {
      started: MessageType.GOLD_LEASE_STARTED,
      credited: MessageType.GOLD_LEASE_RETURN_CREDITED,
      matured: MessageType.GOLD_LEASE_MATURED,
      closed: MessageType.GOLD_LEASE_CLOSED,
    };
    await deliverDigitalMetalCustomerPushNotice({
      tenantId: lease.tenantId,
      branchId: lease.branchId ?? null,
      customerId: lease.customerId,
      type: typeByKind[kind],
      inboxEventKey: `gold_lease.${kind}:${lease._id}${transition ? `:${transition}` : ""}`,
      templateParams: {
        title,
        body,
        deepLink: leaseDeepLink(tenant?.code, lease._id),
        leaseId: lease._id,
        eventAt: new Date().toISOString(),
      },
    });
  } catch (error) {
    logger.warn({ leaseId: lease._id, kind, err: error?.message }, "Gold lease notification failed");
  }
}

/* ───────────────────────────── settings ───────────────────────────── */

export async function getGoldLeaseSettings(req) {
  return settingsDto(await loadSettings(req.auth.tenantId));
}

export async function patchGoldLeaseSettings(req) {
  const tenantId = req.auth.tenantId;
  const body = req.body;
  return withTransaction(async (session) => {
    const current = await GoldLeaseSettings.findOne({ tenantId }).session(session);
    const currentVersion = current?.version ?? 0;
    if (body.expectedVersion !== currentVersion) {
      throw errors.conflict("SETTINGS_VERSION_CONFLICT", "Settings were changed by someone else. Reload and try again.", {
        currentVersion,
      });
    }
    const before = current ? current.toObject() : { ...DEFAULT_GOLD_LEASE_SETTINGS };
    const next = { ...DEFAULT_GOLD_LEASE_SETTINGS, ...before };
    for (const key of ["termMonths", "monthlyBps", "payAccruedOnEarlyClose", "customerSelfServe", "termsText"]) {
      if (body[key] !== undefined) next[key] = body[key];
    }
    if (body.minQuantityUg !== undefined) next.minQuantityUg = parseQuantityUg(body.minQuantityUg);
    if (next.minQuantityUg % UG_GRANULARITY !== 0) {
      throw errors.validation([{ field: "minQuantityUg", message: "Minimum must be in whole milligrams." }]);
    }
    const newVersion = currentVersion + 1;
    const termsChanged = (next.termsText ?? "") !== (before.termsText ?? "");
    const termsVersion = termsChanged || !current ? `GL-${newVersion}` : before.termsVersion;
    const update = {
      termMonths: next.termMonths,
      minQuantityUg: next.minQuantityUg,
      monthlyBps: next.monthlyBps,
      payAccruedOnEarlyClose: next.payAccruedOnEarlyClose,
      customerSelfServe: next.customerSelfServe,
      termsText: next.termsText ?? "",
      termsVersion,
      version: newVersion,
      updatedBy: req.auth.id,
    };
    let saved;
    if (current) {
      saved = await GoldLeaseSettings.findOneAndUpdate(
        { _id: current._id, version: currentVersion },
        { $set: update },
        { session, new: true },
      ).lean();
      if (!saved) throw errors.conflict("SETTINGS_VERSION_CONFLICT", "Settings were changed by someone else. Reload and try again.");
    } else {
      saved = (await GoldLeaseSettings.create([{ _id: createId("glset"), tenantId, ...update }], { session }))[0].toObject();
    }
    await writeAudit({
      req,
      action: "GOLD_LEASE_SETTINGS_UPDATED",
      entityType: AuditEntityType.GOLD_LEASE,
      entityId: saved._id,
      before,
      after: saved,
      session,
    });
    return settingsDto(saved);
  });
}

/* ───────────────────────────── quote ───────────────────────────── */

async function buildQuote({ req, tenant, customer, quantityUg, channel }) {
  assertCanStartLeases(tenant);
  const tenantId = req.auth.tenantId;
  const settings = await loadSettings(tenantId);
  if (channel === "CUSTOMER_APP" && !settings.customerSelfServe) {
    throw new AppError("LEASE_SELF_SERVE_DISABLED", "Please visit the store to start a gold lease.", 403);
  }
  assertQuantityUg(quantityUg, settings.minQuantityUg);
  assertCustomerActive(customer);
  await assertCustomerCanPlaceSell(tenantId, customer._id);
  const wallet = await loadWallet(tenantId, customer._id);
  const free = wallet ? availableUg(wallet) : 0;
  if (free < quantityUg) {
    throw new AppError("INSUFFICIENT_AVAILABLE_UG", "Not enough available gold for this lease.", 409, {
      availableUg: String(free),
    });
  }
  const rate = await loadReadyBuyRate(tenantId);
  const startDate = todayIst();
  const valuePaise = leaseValuePaise(quantityUg, rate.customerBuyRatePerGramPaise);
  const schedule = buildLeaseSchedule({
    startDate,
    termMonths: settings.termMonths,
    valuePaise,
    monthlyBps: settings.monthlyBps,
  });
  if (!schedule.lines.length || schedule.lines.some((line) => line.amountPaise <= 0)) {
    throw new AppError("LEASE_AMOUNT_TOO_SMALL", "This lease is too small to earn a bonus.", 422);
  }
  return { settings, rate, startDate, valuePaise, schedule, wallet, availableUgBefore: free };
}

function quoteDto(q, quantityUg) {
  return {
    quantityUg: String(quantityUg),
    quantityDisplay: formatGrams(quantityUg),
    availableUg: String(q.availableUgBefore),
    rateVersionId: q.rate._id,
    buyRatePerGram: moneyRef(q.rate.customerBuyRatePerGramPaise),
    leaseValue: moneyRef(q.valuePaise),
    monthlyBonus: moneyRef(q.schedule.monthlyBonusPaise),
    monthlyPercent: bpsToPercentString(q.settings.monthlyBps),
    termMonths: q.settings.termMonths,
    startDate: q.startDate,
    maturityDate: q.schedule.maturityDate,
    totalBonus: moneyRef(q.schedule.totalPaise),
    payAccruedOnEarlyClose: q.settings.payAccruedOnEarlyClose,
    schedule: q.schedule.lines.map((line) => scheduleLineDto(line)),
    terms: { version: q.settings.termsVersion },
  };
}

export async function quoteLeaseForCustomer(req) {
  const tenant = await loadTenant(req);
  const customer = await loadSelfCustomer(req);
  const quantityUg = parseQuantityUg(req.body.quantityUg);
  const q = await buildQuote({ req, tenant, customer, quantityUg, channel: "CUSTOMER_APP" });
  return quoteDto(q, quantityUg);
}

export async function quoteLeaseForAdmin(req) {
  const tenant = await loadTenant(req);
  const customer = await loadCustomerForAdmin(req, req.params.customerId);
  const quantityUg = parseQuantityUg(req.body.quantityUg);
  const q = await buildQuote({ req, tenant, customer, quantityUg, channel: "ADMIN" });
  return quoteDto(q, quantityUg);
}

/* ───────────────────────────── create ───────────────────────────── */

async function createLease({ req, customer, channel }) {
  const tenant = await loadTenant(req);
  const tenantId = req.auth.tenantId;
  const headerKey = String(req.headers["x-idempotency-key"] ?? "").trim();
  if (headerKey.length < 8) {
    throw new AppError("IDEMPOTENCY_KEY_REQUIRED", "X-Idempotency-Key is required for this request.", 400);
  }
  const idempotencyKey = `lease:${actorType(req)}:${req.auth.id}:${headerKey}`;
  const existing = await GoldLease.findOne({ tenantId, idempotencyKey }).lean();
  if (existing) {
    if (existing.customerId !== String(customer._id)) {
      throw errors.conflict("IDEMPOTENCY_KEY_REUSED", "This request key was already used for another lease.");
    }
    const lines = await GoldLeaseScheduleLine.find({ tenantId, leaseId: existing._id }).lean();
    return leaseDetailDto(existing, lines, todayIst());
  }

  const quantityUg = parseQuantityUg(req.body.quantityUg);
  const q = await buildQuote({ req, tenant, customer, quantityUg, channel });
  if (!req.body.quoteRateVersionId || req.body.quoteRateVersionId !== q.rate._id) {
    throw new AppError(
      "LEASE_RATE_CHANGED",
      "The gold rate has changed. Please review the updated lease and confirm again.",
      409,
      [{ quote: quoteDto(q, quantityUg) }],
    );
  }
  let termsVersion = null;
  let termsAcceptedAt = null;
  if (channel === "CUSTOMER_APP") {
    if (req.body.termsVersionAccepted !== q.settings.termsVersion) {
      throw new AppError("LEASE_TERMS_NOT_ACCEPTED", "Please accept the latest lease terms.", 422, {
        termsVersion: q.settings.termsVersion,
      });
    }
    termsVersion = q.settings.termsVersion;
    termsAcceptedAt = new Date();
  } else {
    if (req.body.customerConsent !== true) {
      throw errors.validation([
        { field: "customerConsent", message: "Confirm the customer has agreed to the lease terms." },
      ]);
    }
    termsVersion = q.settings.termsVersion;
    termsAcceptedAt = new Date();
  }
  const remarks = String(req.body.remarks ?? "").trim().slice(0, 500);

  const result = await withTransaction(async (session) => {
    const replay = await GoldLease.findOne({ tenantId, idempotencyKey }).session(session).lean();
    if (replay) return { lease: replay, created: false };
    await assertCustomerCanPlaceSellInSession(session, tenantId, customer._id);

    const leaseId = createId("gls");
    const seq = await nextSequence(tenantId, "goldLease", session);
    const leaseNumber = `GL-${String(seq).padStart(6, "0")}`;
    const reservationIdempotencyKey = `gold-lease:${leaseId}:reserve`;

    const { reservation } = await reserveWalletQuantity(session, {
      tenantId,
      customerId: String(customer._id),
      metal: LEASE_METAL,
      finenessPpm: LEASE_FINENESS_PPM,
      quantityUg,
      purpose: "LEASE",
      idempotencyKey: reservationIdempotencyKey,
      journalReferenceType: "GOLD_LEASE",
      journalReferenceId: leaseId,
      metadata: { kind: "GOLD_LEASE", leaseId, leaseNumber },
    });

    const lease = (
      await GoldLease.create(
        [
          {
            _id: leaseId,
            tenantId,
            customerId: String(customer._id),
            branchId: customer.branchId ?? null,
            leaseNumber,
            walletId: reservation.walletId,
            metal: LEASE_METAL,
            finenessPpm: LEASE_FINENESS_PPM,
            quantityUg,
            startDate: q.startDate,
            maturityDate: q.schedule.maturityDate,
            rateVersionId: q.rate._id,
            buyRatePerGramPaise: q.rate.customerBuyRatePerGramPaise,
            valuePaise: q.valuePaise,
            monthlyBps: q.settings.monthlyBps,
            monthlyBonusPaise: q.schedule.monthlyBonusPaise,
            termMonths: q.settings.termMonths,
            payAccruedOnEarlyClose: q.settings.payAccruedOnEarlyClose,
            reservationIdempotencyKey,
            status: "ACTIVE",
            channel,
            termsVersion,
            termsAcceptedAt,
            createdBy: req.auth.id,
            createdByType: actorType(req),
            remarks,
            scheduledPaise: q.schedule.totalPaise,
            idempotencyKey,
          },
        ],
        { session },
      )
    )[0].toObject();

    const lines = q.schedule.lines.map((line) => ({
      _id: createId("glsl"),
      tenantId,
      leaseId,
      customerId: String(customer._id),
      branchId: customer.branchId ?? null,
      seq: line.seq,
      kind: line.kind,
      periodStart: line.periodStart,
      periodEnd: line.periodEnd,
      dueDate: line.dueDate,
      stubDays: line.stubDays,
      amountPaise: line.amountPaise,
      status: LEASE_LINE_STATUS.SCHEDULED,
    }));
    await GoldLeaseScheduleLine.insertMany(lines, { session, ordered: true });

    await writeAudit({
      req,
      action: "GOLD_LEASE_CREATED",
      entityType: AuditEntityType.GOLD_LEASE,
      entityId: leaseId,
      after: lease,
      metadata: { channel, reservationId: reservation._id, customerId: String(customer._id) },
      session,
    });
    return { lease, created: true };
  });

  const lines = await GoldLeaseScheduleLine.find({ tenantId, leaseId: result.lease._id }).lean();
  if (result.created && channel === "CUSTOMER_APP") alertGoldLeaseStarted(result.lease);
  if (result.created) {
    void notifyCustomer(result.lease, "started", {
      title: "Gold lease started",
      body: `${formatGrams(result.lease.quantityUg)} is locked in lease ${result.lease.leaseNumber} until ${result.lease.maturityDate}.`,
    });
  }
  return leaseDetailDto(result.lease, lines, todayIst());
}

export async function createLeaseForCustomer(req) {
  const customer = await loadSelfCustomer(req);
  return createLease({ req, customer, channel: "CUSTOMER_APP" });
}

export async function createLeaseForAdmin(req) {
  const customer = await loadCustomerForAdmin(req, req.params.customerId);
  return createLease({ req, customer, channel: "ADMIN" });
}

/* ───────────────────────────── credit a return ───────────────────────────── */

export async function creditLeaseReturnLine(req) {
  const tenantId = req.auth.tenantId;
  const lineId = req.params.lineId;
  const remarks = String(req.body?.remarks ?? "").trim().slice(0, 500);
  const line = await GoldLeaseScheduleLine.findOne({ _id: lineId, tenantId }).lean();
  if (!line) throw errors.notFound("Lease return");
  const lease = await GoldLease.findOne({ _id: line.leaseId, tenantId }).lean();
  if (!lease) throw errors.notFound("Lease");
  await loadCustomerForAdmin(req, lease.customerId);

  const today = todayIst();
  if (line.status === LEASE_LINE_STATUS.CREDITED) {
    throw errors.conflict("LEASE_LINE_ALREADY_CREDITED", "This lease return is already credited.");
  }
  if (line.status === LEASE_LINE_STATUS.CANCELLED) {
    throw errors.conflict("LEASE_LINE_CANCELLED", "This lease return was cancelled when the lease closed early.");
  }
  if (parseCalendarDate(line.dueDate) > parseCalendarDate(today)) {
    throw errors.conflict("LEASE_LINE_NOT_DUE", `This lease return is due on ${line.dueDate}.`, { dueDate: line.dueDate });
  }
  if (!Number.isSafeInteger(line.amountPaise) || line.amountPaise <= 0) {
    throw errors.conflict("LEASE_STATE_CONFLICT", "This lease return has no amount to credit.");
  }
  const rate = await loadReadyBuyRate(tenantId);
  const creditUg = bonusPaiseToUg(line.amountPaise, rate.customerBuyRatePerGramPaise);
  if (creditUg <= 0) {
    throw new AppError("LEASE_CREDIT_TOO_SMALL", "The return amount is too small to credit as gold.", 422);
  }

  const outcome = await withTransaction(async (session) => {
    const now = new Date();
    const claimed = await GoldLeaseScheduleLine.findOneAndUpdate(
      { _id: lineId, tenantId, status: LEASE_LINE_STATUS.SCHEDULED, dueDate: { $lte: today } },
      {
        $set: {
          status: LEASE_LINE_STATUS.CREDITED,
          creditedAt: now,
          creditedBy: req.auth.id,
          creditedUg: creditUg,
          creditRatePerGramPaise: rate.customerBuyRatePerGramPaise,
          creditRateVersionId: rate._id,
          remarks,
        },
      },
      { session, new: true },
    ).lean();
    if (!claimed) {
      const fresh = await GoldLeaseScheduleLine.findOne({ _id: lineId, tenantId }).session(session).lean();
      if (fresh?.status === LEASE_LINE_STATUS.CREDITED) {
        throw errors.conflict("LEASE_LINE_ALREADY_CREDITED", "This lease return is already credited.");
      }
      if (fresh?.status === LEASE_LINE_STATUS.CANCELLED) {
        throw errors.conflict("LEASE_LINE_CANCELLED", "This lease return was cancelled when the lease closed early.");
      }
      throw errors.conflict("LEASE_LINE_NOT_DUE", "This lease return is not due yet.");
    }
    const leaseNow = await GoldLease.findOne({ _id: lease._id, tenantId }).session(session).lean();
    if (!leaseNow || leaseNow.customerId !== claimed.customerId) {
      throw errors.conflict("LEASE_STATE_CONFLICT", "Lease does not match this return line.");
    }
    const credit = await creditWalletFromLeaseReturn(session, {
      tenantId,
      customerId: leaseNow.customerId,
      metal: leaseNow.metal,
      finenessPpm: leaseNow.finenessPpm,
      quantityUg: creditUg,
      leaseId: leaseNow._id,
      lineId,
      metadata: {
        kind: "LEASE_RETURN",
        leaseNumber: leaseNow.leaseNumber,
        seq: claimed.seq,
        amountPaise: claimed.amountPaise,
        ratePerGramPaise: rate.customerBuyRatePerGramPaise,
        rateVersionId: rate._id,
        dueDate: claimed.dueDate,
      },
    });
    if (credit.idempotent) {
      // The journal exists but the line was still SCHEDULED: refuse rather than guess.
      throw errors.conflict("LEASE_STATE_CONFLICT", "A wallet credit already exists for this return. Contact support.");
    }
    await GoldLeaseScheduleLine.updateOne(
      { _id: lineId, tenantId, status: LEASE_LINE_STATUS.CREDITED },
      { $set: { journalId: credit.journalId } },
      { session },
    );
    const updatedLease = await GoldLease.findOneAndUpdate(
      { _id: leaseNow._id, tenantId },
      { $inc: { creditedPaise: claimed.amountPaise, creditedUg: creditUg, creditedLines: 1 } },
      { session, new: true },
    ).lean();
    await writeAudit({
      req,
      action: "GOLD_LEASE_RETURN_CREDITED",
      entityType: AuditEntityType.GOLD_LEASE,
      entityId: leaseNow._id,
      before: { lineId, status: LEASE_LINE_STATUS.SCHEDULED },
      after: {
        lineId,
        status: LEASE_LINE_STATUS.CREDITED,
        amountPaise: claimed.amountPaise,
        creditedUg: creditUg,
        ratePerGramPaise: rate.customerBuyRatePerGramPaise,
        journalId: credit.journalId,
      },
      metadata: { customerId: leaseNow.customerId, remarks },
      session,
    });
    return { lease: updatedLease, line: { ...claimed, journalId: credit.journalId } };
  });

  void notifyCustomer(outcome.lease, "credited", {
    title: "Lease bonus credited",
    body: `${formatGrams(outcome.line.creditedUg)} (${moneyRef(outcome.line.amountPaise).amountDisplay}) was added to your gold wallet from lease ${outcome.lease.leaseNumber}.`,
    transition: lineId,
  });
  const lines = await GoldLeaseScheduleLine.find({ tenantId, leaseId: outcome.lease._id }).lean();
  return { line: scheduleLineDto(outcome.line), lease: leaseDetailDto(outcome.lease, lines, todayIst()) };
}

/* ───────────────────────────── maturity ───────────────────────────── */

/** Release a lease on/after its maturity date. Idempotent; safe to call concurrently. */
export async function matureLease(leaseRow, { today = todayIst(), req = null } = {}) {
  const tenantId = leaseRow.tenantId;
  const outcome = await withTransaction(async (session) => {
    const now = new Date();
    const lease = await GoldLease.findOneAndUpdate(
      { _id: leaseRow._id, tenantId, status: "ACTIVE", maturityDate: { $lte: today } },
      {
        $set: {
          status: "MATURED",
          releasedAt: now,
          closedAt: now,
          closedBy: req?.auth?.id ?? "system",
          closedByType: req ? actorType(req) : "SYSTEM",
        },
      },
      { session, new: true },
    ).lean();
    if (!lease) return { matured: false };
    await releaseReservation(
      session,
      tenantId,
      lease.reservationIdempotencyKey,
      `gold-lease:${lease._id}:release`,
    );
    await writeAudit({
      req: req ?? systemReq(tenantId, lease.branchId),
      action: "GOLD_LEASE_MATURED",
      entityType: AuditEntityType.GOLD_LEASE,
      entityId: lease._id,
      before: { status: "ACTIVE" },
      after: { status: "MATURED", releasedAt: now, quantityUg: lease.quantityUg },
      actorType: req ? undefined : AuditActorType.SYSTEM,
      session,
    });
    return { matured: true, lease };
  });
  if (outcome.matured) {
    void notifyCustomer(outcome.lease, "matured", {
      title: "Gold lease completed",
      body: `Lease ${outcome.lease.leaseNumber} has matured. ${formatGrams(outcome.lease.quantityUg)} is now available in your wallet.`,
    });
  }
  return outcome;
}

export async function runGoldLeaseMaturity({ today = todayIst(), batchSize = 100 } = {}) {
  let cursor = null;
  let matured = 0;
  let failed = 0;
  for (let batch = 0; batch < 1_000; batch += 1) {
    const query = { status: "ACTIVE", maturityDate: { $lte: today } };
    if (cursor) query._id = { $gt: cursor };
    const rows = await GoldLease.find(query).sort({ _id: 1 }).limit(batchSize).select("_id tenantId").lean();
    if (!rows.length) break;
    for (const row of rows) {
      try {
        const result = await matureLease(row, { today });
        if (result.matured) matured += 1;
      } catch (error) {
        failed += 1;
        logger.error({ leaseId: row._id, tenantId: row.tenantId, code: error?.code, err: error?.message }, "Gold lease maturity failed");
      }
    }
    cursor = rows.at(-1)._id;
    if (rows.length < batchSize) break;
  }
  return { matured, failed };
}

/* ───────────────────────────── early close ───────────────────────────── */

async function loadLeaseForActor(req, leaseId, { customerSelf }) {
  const lease = await GoldLease.findOne({ _id: leaseId, tenantId: req.auth.tenantId }).lean();
  if (!lease) throw errors.notFound("Lease");
  if (customerSelf) {
    if (lease.customerId !== String(req.auth.id)) throw errors.notFound("Lease");
  } else {
    await loadCustomerForAdmin(req, lease.customerId);
  }
  return lease;
}

function planCloseFor(lease, lines, closeDate) {
  return planEarlyClose({
    lines,
    startDate: lease.startDate,
    closeDate,
    maturityDate: lease.maturityDate,
    valuePaise: lease.valuePaise,
    monthlyBps: lease.monthlyBps,
    payAccrued: lease.payAccruedOnEarlyClose,
  });
}

async function closeQuote(req, { customerSelf }) {
  const lease = await loadLeaseForActor(req, req.params.leaseId, { customerSelf });
  if (lease.status !== "ACTIVE") {
    throw errors.conflict("LEASE_NOT_ACTIVE", "This lease is no longer active.", { status: lease.status });
  }
  const today = todayIst();
  const lines = await GoldLeaseScheduleLine.find({ tenantId: lease.tenantId, leaseId: lease._id }).lean();
  if (parseCalendarDate(today) >= parseCalendarDate(lease.maturityDate)) {
    return {
      closeDate: today,
      atMaturity: true,
      releaseQuantityUg: String(lease.quantityUg),
      releaseQuantityDisplay: formatGrams(lease.quantityUg),
      finalBonus: null,
      finalBonusDays: 0,
      cancelledLines: 0,
      unpaidDueLines: lines
        .filter((l) => l.status === LEASE_LINE_STATUS.SCHEDULED)
        .map(scheduleLineDto),
    };
  }
  const plan = planCloseFor(lease, lines, today);
  const keep = new Set(plan.keepIds);
  return {
    closeDate: today,
    atMaturity: false,
    releaseQuantityUg: String(lease.quantityUg),
    releaseQuantityDisplay: formatGrams(lease.quantityUg),
    finalBonus: plan.earlyCloseLine ? moneyRef(plan.earlyCloseLine.amountPaise) : null,
    finalBonusDays: plan.earlyCloseLine ? plan.earlyCloseLine.stubDays : 0,
    cancelledLines: plan.cancelIds.length,
    cancelledBonus: moneyRef(
      lines.filter((l) => plan.cancelIds.includes(l._id)).reduce((sum, l) => sum + l.amountPaise, 0),
    ),
    unpaidDueLines: lines
      .filter((l) => keep.has(l._id) && l.status === LEASE_LINE_STATUS.SCHEDULED)
      .map(scheduleLineDto),
  };
}

export const closeQuoteForCustomer = (req) => closeQuote(req, { customerSelf: true });
export const closeQuoteForAdmin = (req) => closeQuote(req, { customerSelf: false });

async function closeLease(req, { customerSelf }) {
  const lease = await loadLeaseForActor(req, req.params.leaseId, { customerSelf });
  const tenantId = lease.tenantId;
  const reason = String(req.body?.reason ?? "").trim().slice(0, 500);
  const today = todayIst();
  if (lease.status !== "ACTIVE") {
    throw errors.conflict("LEASE_NOT_ACTIVE", "This lease is no longer active.", { status: lease.status });
  }
  if (parseCalendarDate(today) >= parseCalendarDate(lease.maturityDate)) {
    // At or past maturity an early close is just a maturity release.
    const result = await matureLease(lease, { today, req });
    if (!result.matured) throw errors.conflict("LEASE_NOT_ACTIVE", "This lease is no longer active.");
    const lines = await GoldLeaseScheduleLine.find({ tenantId, leaseId: lease._id }).lean();
    return leaseDetailDto(result.lease, lines, todayIst());
  }

  const outcome = await withTransaction(async (session) => {
    const now = new Date();
    const claimed = await GoldLease.findOneAndUpdate(
      { _id: lease._id, tenantId, status: "ACTIVE", maturityDate: { $gt: today } },
      {
        $set: {
          status: "CLOSED_EARLY",
          closedAt: now,
          closedBy: req.auth.id,
          closedByType: actorType(req),
          closeDate: today,
          closeReason: reason,
          releasedAt: now,
        },
      },
      { session, new: true },
    ).lean();
    if (!claimed) throw errors.conflict("LEASE_NOT_ACTIVE", "This lease is no longer active.");

    const lines = await GoldLeaseScheduleLine.find({ tenantId, leaseId: claimed._id }).session(session).lean();
    const plan = planCloseFor(claimed, lines, today);
    if (plan.cancelIds.length) {
      const res = await GoldLeaseScheduleLine.updateMany(
        { tenantId, leaseId: claimed._id, _id: { $in: plan.cancelIds }, status: LEASE_LINE_STATUS.SCHEDULED },
        { $set: { status: LEASE_LINE_STATUS.CANCELLED, cancelledAt: now } },
        { session },
      );
      if (res.modifiedCount !== plan.cancelIds.length) {
        throw errors.conflict("LEASE_STATE_CONFLICT", "Lease schedule changed while closing. Try again.");
      }
    }
    if (plan.earlyCloseLine) {
      await GoldLeaseScheduleLine.create(
        [
          {
            _id: createId("glsl"),
            tenantId,
            leaseId: claimed._id,
            customerId: claimed.customerId,
            branchId: claimed.branchId ?? null,
            ...plan.earlyCloseLine,
            status: LEASE_LINE_STATUS.SCHEDULED,
          },
        ],
        { session },
      );
    }
    const cancelled = new Set(plan.cancelIds);
    const scheduledPaise = lines
      .filter((l) => l.status !== LEASE_LINE_STATUS.CANCELLED && !cancelled.has(l._id))
      .reduce((sum, l) => sum + l.amountPaise, 0) + (plan.earlyCloseLine?.amountPaise ?? 0);
    const updated = await GoldLease.findOneAndUpdate(
      { _id: claimed._id, tenantId, status: "CLOSED_EARLY" },
      { $set: { scheduledPaise } },
      { session, new: true },
    ).lean();
    await releaseReservation(
      session,
      tenantId,
      claimed.reservationIdempotencyKey,
      `gold-lease:${claimed._id}:release`,
    );
    await writeAudit({
      req,
      action: "GOLD_LEASE_CLOSED_EARLY",
      entityType: AuditEntityType.GOLD_LEASE,
      entityId: claimed._id,
      before: { status: "ACTIVE", scheduledPaise: lease.scheduledPaise },
      after: {
        status: "CLOSED_EARLY",
        closeDate: today,
        scheduledPaise,
        cancelledLineIds: plan.cancelIds,
        earlyCloseAmountPaise: plan.earlyCloseLine?.amountPaise ?? 0,
        earlyCloseDays: plan.earlyCloseLine?.stubDays ?? 0,
      },
      metadata: { reason, customerId: claimed.customerId },
      session,
    });
    return { lease: updated };
  });

  void notifyCustomer(outcome.lease, "closed", {
    title: "Gold lease closed",
    body: `Lease ${outcome.lease.leaseNumber} was closed early. ${formatGrams(outcome.lease.quantityUg)} is now available in your wallet.`,
  });
  const lines = await GoldLeaseScheduleLine.find({ tenantId, leaseId: outcome.lease._id }).lean();
  return leaseDetailDto(outcome.lease, lines, todayIst());
}

export const closeLeaseForCustomer = (req) => closeLease(req, { customerSelf: true });
export const closeLeaseForAdmin = (req) => closeLease(req, { customerSelf: false });

/* ───────────────────────────── reads ───────────────────────────── */

function clampLimit(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 25;
  return Math.min(MAX_LIST_LIMIT, Math.trunc(n));
}

function statusFilter(raw) {
  if (!raw) return null;
  const values = String(raw).split(",").map((s) => s.trim()).filter(Boolean);
  const allowed = values.filter((v) => ["ACTIVE", "MATURED", "CLOSED_EARLY"].includes(v));
  if (!allowed.length) throw errors.validation([{ field: "status", message: "Unknown lease status." }]);
  return allowed;
}

async function attachCustomers(tenantId, customerIds) {
  const ids = [...new Set(customerIds.map(String))];
  if (!ids.length) return new Map();
  const rows = await Customer.find({ tenantId, _id: { $in: ids } })
    .select("_id name mobile customerNumber branchId")
    .lean();
  return new Map(
    rows.map((c) => [
      String(c._id),
      { id: c._id, name: c.name, mobile: c.mobile, customerNumber: c.customerNumber ?? null, branchId: c.branchId ?? null },
    ]),
  );
}

async function listLeases({ req, filter }) {
  const tenantId = req.auth.tenantId;
  const limit = clampLimit(req.query.limit);
  const query = { tenantId, ...filter };
  if (req.query.cursor) query._id = { $lt: String(req.query.cursor) };
  const rows = await GoldLease.find(query).sort({ _id: -1 }).limit(limit + 1).lean();
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const lineMap = await linesByLease(tenantId, page.map((r) => r._id));
  const today = todayIst();
  return {
    rows: page,
    items: page.map((row) => leaseSummaryDto(row, lineMap.get(row._id) ?? [], today)),
    meta: { nextCursor: hasMore ? page.at(-1)._id : null, hasMore, limit },
  };
}

export async function listLeasesForAdmin(req) {
  const filter = {};
  const statuses = statusFilter(req.query.status);
  if (statuses) filter.status = { $in: statuses };
  if (req.query.customerId) {
    await loadCustomerForAdmin(req, String(req.query.customerId));
    filter.customerId = String(req.query.customerId);
  }
  if (isBranchScoped(req)) {
    const branchId = scopeBranchId(req);
    if (!branchId) throw errors.forbidden("No branch scope.");
    filter.branchId = branchId;
  } else if (req.query.branchId && req.query.branchId !== "ALL") {
    filter.branchId = String(req.query.branchId);
  }
  const { rows, items, meta } = await listLeases({ req, filter });
  const customers = await attachCustomers(req.auth.tenantId, rows.map((r) => r.customerId));
  return { data: items.map((item) => ({ ...item, customer: customers.get(item.customerId) ?? null })), meta };
}

export async function getLeaseForAdmin(req) {
  const lease = await loadLeaseForActor(req, req.params.leaseId, { customerSelf: false });
  const lines = await GoldLeaseScheduleLine.find({ tenantId: lease.tenantId, leaseId: lease._id }).lean();
  const customers = await attachCustomers(lease.tenantId, [lease.customerId]);
  return { ...leaseDetailDto(lease, lines, todayIst()), customer: customers.get(lease.customerId) ?? null };
}

export async function listLeasesForCustomer(req) {
  const filter = { customerId: String(req.auth.id) };
  const statuses = statusFilter(req.query.status);
  if (statuses) filter.status = { $in: statuses };
  const { items, meta } = await listLeases({ req, filter });
  return { data: items, meta };
}

export async function getLeaseForCustomer(req) {
  const lease = await loadLeaseForActor(req, req.params.leaseId, { customerSelf: true });
  const lines = await GoldLeaseScheduleLine.find({ tenantId: lease.tenantId, leaseId: lease._id }).lean();
  return leaseDetailDto(lease, lines, todayIst());
}

export async function listReturnsDue(req) {
  const tenantId = req.auth.tenantId;
  const today = todayIst();
  const upTo = req.query.upTo ? String(req.query.upTo) : today;
  parseCalendarDate(upTo);
  const limit = clampLimit(req.query.limit ?? 100);
  const query = { tenantId, status: LEASE_LINE_STATUS.SCHEDULED, dueDate: { $lte: upTo } };
  if (isBranchScoped(req)) {
    const branchId = scopeBranchId(req);
    if (!branchId) throw errors.forbidden("No branch scope.");
    query.branchId = branchId;
  } else if (req.query.branchId && req.query.branchId !== "ALL") {
    query.branchId = String(req.query.branchId);
  }
  if (req.query.cursor) {
    const [dueDate, id] = String(req.query.cursor).split("|");
    parseCalendarDate(dueDate);
    query.$or = [{ dueDate: { $gt: dueDate } }, { dueDate, _id: { $gt: id } }];
  }
  const rows = await GoldLeaseScheduleLine.find(query).sort({ dueDate: 1, _id: 1 }).limit(limit + 1).lean();
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const leases = await GoldLease.find({ tenantId, _id: { $in: [...new Set(page.map((r) => r.leaseId))] } })
    .select("_id leaseNumber status quantityUg maturityDate customerId")
    .lean();
  const leaseById = new Map(leases.map((l) => [l._id, l]));
  const customers = await attachCustomers(tenantId, page.map((r) => r.customerId));
  let rate = null;
  try {
    rate = await loadReadyBuyRate(tenantId);
  } catch {
    rate = null;
  }
  const totals = await GoldLeaseScheduleLine.aggregate([
    { $match: { tenantId, status: LEASE_LINE_STATUS.SCHEDULED, dueDate: { $lte: upTo }, ...(query.branchId ? { branchId: query.branchId } : {}) } },
    { $group: { _id: null, count: { $sum: 1 }, amountPaise: { $sum: "$amountPaise" } } },
  ]);
  return {
    data: page.map((line) => {
      const lease = leaseById.get(line.leaseId);
      return {
        ...scheduleLineDto(line),
        isDue: parseCalendarDate(line.dueDate) <= parseCalendarDate(today),
        estimatedUg: rate ? String(bonusPaiseToUg(line.amountPaise, rate.customerBuyRatePerGramPaise)) : null,
        estimatedDisplay: rate ? formatGrams(bonusPaiseToUg(line.amountPaise, rate.customerBuyRatePerGramPaise)) : null,
        lease: lease
          ? {
              id: lease._id,
              leaseNumber: lease.leaseNumber,
              status: lease.status,
              quantityUg: String(lease.quantityUg),
              quantityDisplay: formatGrams(lease.quantityUg),
              maturityDate: lease.maturityDate,
            }
          : null,
        customer: customers.get(line.customerId) ?? null,
      };
    }),
    meta: {
      nextCursor: hasMore ? `${page.at(-1).dueDate}|${page.at(-1)._id}` : null,
      hasMore,
      limit,
      upTo,
      today,
      totalCount: totals[0]?.count ?? 0,
      totalAmount: moneyRef(totals[0]?.amountPaise ?? 0),
      buyRatePerGram: rate ? moneyRef(rate.customerBuyRatePerGramPaise) : null,
      rateVersionId: rate?._id ?? null,
      rateReady: Boolean(rate),
    },
  };
}

export async function getLeaseSummaryForAdmin(req) {
  const tenantId = req.auth.tenantId;
  const today = todayIst();
  let branchMatch = {};
  if (isBranchScoped(req)) {
    const branchId = scopeBranchId(req);
    if (!branchId) throw errors.forbidden("No branch scope.");
    branchMatch = { branchId };
  } else if (req.query?.branchId && req.query.branchId !== "ALL") {
    branchMatch = { branchId: String(req.query.branchId) };
  }
  const in30 = new Date(parseCalendarDate(today) + 30 * 86_400_000).toISOString().slice(0, 10);
  const [active, due, maturing] = await Promise.all([
    GoldLease.aggregate([
      { $match: { tenantId, status: "ACTIVE", ...branchMatch } },
      { $group: { _id: null, count: { $sum: 1 }, quantityUg: { $sum: "$quantityUg" }, valuePaise: { $sum: "$valuePaise" } } },
    ]),
    GoldLeaseScheduleLine.aggregate([
      { $match: { tenantId, status: LEASE_LINE_STATUS.SCHEDULED, dueDate: { $lte: today }, ...branchMatch } },
      { $group: { _id: null, count: { $sum: 1 }, amountPaise: { $sum: "$amountPaise" } } },
    ]),
    GoldLease.countDocuments({ tenantId, status: "ACTIVE", maturityDate: { $lte: in30 }, ...branchMatch }),
  ]);
  return {
    today,
    activeCount: active[0]?.count ?? 0,
    lockedUg: String(active[0]?.quantityUg ?? 0),
    lockedDisplay: formatGrams(active[0]?.quantityUg ?? 0),
    activeValue: moneyRef(active[0]?.valuePaise ?? 0),
    dueCount: due[0]?.count ?? 0,
    dueAmount: moneyRef(due[0]?.amountPaise ?? 0),
    maturingIn30Days: maturing,
  };
}

/** Customer-facing availability card. Never throws for "not available" — returns enabled:false. */
export async function getLeaseCapabilityForCustomer(req) {
  const tenant = await loadTenant(req);
  const tenantId = req.auth.tenantId;
  const entitled = goldLeaseEntitled(tenant);
  const hasLeases = await GoldLease.exists({ tenantId, customerId: String(req.auth.id) });
  if (!entitled && !hasLeases) {
    return { enabled: false, canStart: false, blockers: [{ code: "GOLD_LEASE_DISABLED", message: "Gold Lease is not available." }] };
  }
  const settings = await loadSettings(tenantId);
  const wallet = await loadWallet(tenantId, req.auth.id);
  const lockedMap = wallet
    ? await DigitalMetalReservation.aggregate([
        { $match: { tenantId, walletId: wallet._id, purpose: "LEASE", status: "ACTIVE" } },
        { $group: { _id: null, quantityUg: { $sum: "$quantityUg" } } },
      ])
    : [];
  const blockers = [];
  if (!entitled) blockers.push({ code: "GOLD_LEASE_DISABLED", message: "New gold leases are not available." });
  const access = presentDigitalMetalsAccessState(tenant);
  if (entitled && !access.active) {
    blockers.push({
      code: access.paused ? "DIGITAL_METALS_PAUSED" : "DIGITAL_METALS_DISABLED",
      message: access.paused ? "Digital gold trading is paused." : "Digital gold is not available.",
    });
  }
  if (!settings.customerSelfServe) {
    blockers.push({ code: "LEASE_SELF_SERVE_DISABLED", message: "Please visit the store to start a gold lease." });
  }
  const free = wallet ? availableUg(wallet) : 0;
  if (free < settings.minQuantityUg) {
    blockers.push({
      code: "INSUFFICIENT_AVAILABLE_UG",
      message: `You need at least ${formatGrams(settings.minQuantityUg)} of available gold to start a lease.`,
    });
  }
  try {
    await assertCustomerCanPlaceSell(tenantId, req.auth.id);
  } catch (error) {
    blockers.push({ code: error.code ?? "DIGITAL_METALS_RISK_HOLD", message: "Your account needs a store visit before starting a lease." });
  }
  let rate = null;
  try {
    rate = await loadReadyBuyRate(tenantId);
  } catch (error) {
    blockers.push({ code: error.code ?? "RATE_MISSING", message: "Today's gold rate is not available yet." });
  }
  return {
    enabled: true,
    canStart: blockers.length === 0,
    selfServe: settings.customerSelfServe,
    termMonths: settings.termMonths,
    minQuantityUg: String(settings.minQuantityUg),
    minQuantityDisplay: formatGrams(settings.minQuantityUg),
    monthlyPercent: bpsToPercentString(settings.monthlyBps),
    payAccruedOnEarlyClose: settings.payAccruedOnEarlyClose,
    availableUg: String(free),
    availableDisplay: formatGrams(free),
    lockedForLeaseUg: String(lockedMap[0]?.quantityUg ?? 0),
    buyRatePerGram: rate ? moneyRef(rate.customerBuyRatePerGramPaise) : null,
    terms: { version: settings.termsVersion, text: settings.termsText ?? "" },
    blockers,
  };
}

/** Admin: lease panel data for one customer (available gold + their leases). */
export async function getCustomerLeaseOverviewForAdmin(req) {
  const tenant = await loadTenant(req);
  const customer = await loadCustomerForAdmin(req, req.params.customerId);
  const tenantId = req.auth.tenantId;
  const settings = await loadSettings(tenantId);
  const wallet = await loadWallet(tenantId, customer._id);
  const rows = await GoldLease.find({ tenantId, customerId: String(customer._id) }).sort({ _id: -1 }).limit(100).lean();
  const lineMap = await linesByLease(tenantId, rows.map((r) => r._id));
  const today = todayIst();
  return {
    canStart: goldLeaseEntitled(tenant) && presentDigitalMetalsAccessState(tenant).active,
    settings: settingsDto(settings),
    availableUg: String(wallet ? availableUg(wallet) : 0),
    availableDisplay: formatGrams(wallet ? availableUg(wallet) : 0),
    heldUg: String(wallet?.heldUg ?? 0),
    leases: rows.map((row) => leaseSummaryDto(row, lineMap.get(row._id) ?? [], today)),
  };
}

/** Consistency check used by tests / ops: every ACTIVE lease has exactly one ACTIVE reservation of its size. */
export async function verifyLeaseReservationIntegrity(tenantId, leaseId) {
  const lease = await GoldLease.findOne({ _id: leaseId, tenantId }).lean();
  if (!lease) return { ok: false, reason: "LEASE_NOT_FOUND" };
  const reservation = await DigitalMetalReservation.findOne({ tenantId, idempotencyKey: lease.reservationIdempotencyKey }).lean();
  if (!reservation) return { ok: false, reason: "RESERVATION_MISSING" };
  const expected = lease.status === "ACTIVE" ? "ACTIVE" : "RELEASED";
  if (reservation.status !== expected) return { ok: false, reason: "RESERVATION_STATUS_MISMATCH", reservation: reservation.status };
  if (reservation.quantityUg !== lease.quantityUg) return { ok: false, reason: "RESERVATION_QUANTITY_MISMATCH" };
  const credited = await DigitalMetalJournal.countDocuments({ tenantId, referenceType: "LEASE_RETURN", "metadata.leaseId": leaseId });
  if (credited !== lease.creditedLines) return { ok: false, reason: "CREDIT_COUNT_MISMATCH" };
  return { ok: true };
}
