import { updateOneTimeGoldPeriods } from "./one-time-gold-benefit.service.js";
import { collectionPaymentWeightMg } from "../lib/collection-schedule.js";
import { maturityGoldRules } from "../lib/maturity-gold-benefit.js";
import { adjustCollectionBonusAfterRefund } from "../lib/collection-maturity-bonus.js";
import {
  AuditEntityType,
  CashAdjustmentDirection,
  CashHandoverStatus,
  LedgerEntryType,
  LinkStatus,
  ManualPaymentMode,
  PAYMENT_MODE_LABELS,
  PAYMENT_MODE_ORDER,
  PaymentIntentStatus,
  PaymentMode,
  PaymentSource,
  PaymentStatus,
  SchemeStatus,
  TenantRole,
  ValueBasis,
} from "../constants/enums.js";
import {
  CashAdjustment,
  CashHandover,
  Customer,
  LedgerEntry,
  OutboxEvent,
  Payment,
  PaymentIntent,
  PaymentLink,
  Scheme,
  Tenant,
} from "../models/index.js";
import { createId } from "../lib/ids.js";
import {
  gatewayMerchantOrderIdForInitiation,
  gatewayMerchantOrderIdWritePatch,
} from "../lib/phonepe-gateway-merchant-order-id.js";
import { randomToken, sha256 } from "../lib/crypto.js";
import { errors, AppError } from "../lib/app-error.js";
import { paymentGoldAccrualDto } from "../lib/payment-gold-dto.js";
import { gatewayTxFaultCheckpoint } from "../lib/gateway-tx-faults.js";
import { withTransaction } from "../lib/transaction.js";
import { today } from "../lib/date.js";
import { assertPlatformCapability } from "../lib/feature-entitlements.js";
import { env } from "../config/env.js";
import { clampPayableQuoteToPhonePe } from "../lib/phonepe-checkout-limits.js";
import { logger } from "../config/logger.js";
import { writeAudit } from "./audit.service.js";
import {
  assertStaffCanAccessScheme,
  payableRange,
  rebuildSchemeProjection,
} from "./scheme.service.js";
import { currentGoldRate } from "./tenant.service.js";
import { paginate } from "../lib/pagination.js";
import {
  initiatePhonePeCustomerCheckout,
  readCheckoutChannel,
  readClientPlatform,
} from "../lib/phonepe-customer-checkout-init.js";
import {
  mergePhonePeProviderInitPayload,
  PhonePePersistedCheckoutChannel,
  reopenablePhonePeCheckout,
} from "../lib/phonepe-customer-web-checkout.js";
import { phonePeSdkWebGatewayUrl } from "../lib/phonepe-gateway-url.js";
import { nextSchemeLedgerSequence, nextSequence } from "./sequence.service.js";
import { dateMatch, searchRegex } from "../lib/query-filters.js";
import { gatewayAccountKeyFilter, parseGatewayAccountKey } from "../lib/phonepe-gateway-account.js";
import { paymentGatewayDto } from "../lib/payment-gateway-dto.js";
import {
  agentCollectedPaymentMatch,
  paymentListScope,
  resolvePaymentBranchId,
} from "../lib/payment-scope.js";
import { moneyRef } from "../lib/money.js";
import {
  NET_COLLECTION_PAYMENT_STATUSES,
  netAmountPaiseExpression,
  paymentNetMoneyRefs,
} from "../lib/payment-net-aggregation.js";
import { assertCustomerPaymentsEnabled } from "../lib/customer-app-access.js";
import { cashBalance, lockCashStaffCustody } from "./cash.service.js";
import {
  branchDto,
  loadBranchMap,
  loadUserMap,
  userDto,
} from "../lib/relation-maps.js";

function fillPaymentModes(modeRows) {
  const includeLegacy = modeRows.some(
    (row) => row._id === PaymentMode.LEGACY_ONLINE,
  );
  const order = PAYMENT_MODE_ORDER.filter(
    (mode) => mode !== PaymentMode.LEGACY_ONLINE || includeLegacy,
  );
  return order.map((mode) => {
    const row = modeRows.find((item) => item._id === mode);
    return {
      mode,
      label: PAYMENT_MODE_LABELS[mode] ?? mode,
      count: row?.count ?? 0,
      amount: moneyRef(row?.netAmountPaise ?? row?.amountPaise ?? 0),
    };
  });
}

async function paymentListSummary(req, filters, query) {
  const match = { ...(await paymentListScope(req)), ...filters };
  const modeMatch = { ...match };
  if (!filters.status) {
    modeMatch.status = { $in: [...NET_COLLECTION_PAYMENT_STATUSES] };
  }
  const netExpr = netAmountPaiseExpression();

  const statusGroupFields = {
    count: { $sum: 1 },
    grossAmountPaise: { $sum: { $ifNull: ["$amountPaise", 0] } },
    refundedAmountPaise: { $sum: { $ifNull: ["$refundedAmountPaise", 0] } },
    netAmountPaise: { $sum: netExpr },
  };

  const [totals, byStatus, byModeAgg, netSettled] = await Promise.all([
    Payment.aggregate([
      { $match: match },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          totalGrossAmountPaise: { $sum: { $ifNull: ["$amountPaise", 0] } },
        },
      },
    ]),
    Payment.aggregate([
      { $match: match },
      { $group: { _id: "$status", ...statusGroupFields } },
    ]),
    Payment.aggregate([
      { $match: modeMatch },
      {
        $group: {
          _id: "$mode",
          count: { $sum: 1 },
          netAmountPaise: { $sum: netExpr },
        },
      },
    ]),
    Payment.aggregate([
      {
        $match: {
          ...match,
          status: { $in: [...NET_COLLECTION_PAYMENT_STATUSES] },
        },
      },
      { $addFields: { netPaise: netExpr } },
      { $match: { netPaise: { $gt: 0 } } },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          totalNetPaise: { $sum: "$netPaise" },
        },
      },
    ]),
  ]);

  const statusRow = (status) =>
    byStatus.find((row) => row._id === status) ?? {
      count: 0,
      grossAmountPaise: 0,
      refundedAmountPaise: 0,
      netAmountPaise: 0,
    };
  const success = statusRow(PaymentStatus.SUCCESS);
  const partial = statusRow(PaymentStatus.PARTIALLY_REFUNDED);
  const pending = statusRow(PaymentStatus.PENDING);
  const failed = statusRow(PaymentStatus.FAILED);
  const reversed = statusRow(PaymentStatus.REVERSED);
  const collectedGrossPaise =
    success.grossAmountPaise + partial.grossAmountPaise;
  const collectedRefundedPaise =
    success.refundedAmountPaise + partial.refundedAmountPaise;
  const fullyReversedGrossPaise = reversed.grossAmountPaise;
  const byMode = fillPaymentModes(
    byModeAgg.map((row) => ({ ...row, amountPaise: row.netAmountPaise })),
  );
  const settledCount = netSettled[0]?.count ?? 0;
  const settledNetPaise = netSettled[0]?.totalNetPaise ?? 0;

  const summary = {
    count: totals[0]?.count ?? 0,
    successfulCount: settledCount,
    pendingCount: pending.count,
    failedCount: failed.count,
    reversedCount: reversed.count,
    partialRefundedCount: partial.count,
    totalAmount: moneyRef(totals[0]?.totalGrossAmountPaise ?? 0),
    totalNetAmount: moneyRef(settledNetPaise),
    successfulAmount: moneyRef(settledNetPaise),
    netCollectedAmount: moneyRef(settledNetPaise),
    grossSuccessfulAmount: moneyRef(collectedGrossPaise),
    refundedAmount: moneyRef(collectedRefundedPaise),
    totalRefundedAmount: moneyRef(
      collectedRefundedPaise + fullyReversedGrossPaise,
    ),
    fullyReversedAmount: moneyRef(fullyReversedGrossPaise),
    pendingAmount: moneyRef(pending.grossAmountPaise),
    failedAmount: moneyRef(failed.grossAmountPaise),
    reversedAmount: moneyRef(fullyReversedGrossPaise),
    averageSuccessfulPayment:
      settledCount > 0
        ? moneyRef(Math.round(settledNetPaise / settledCount))
        : moneyRef(0),
    averageNetPayment:
      settledCount > 0
        ? moneyRef(Math.round(settledNetPaise / settledCount))
        : moneyRef(0),
    byMode,
    byStatus: [
      PaymentStatus.SUCCESS,
      PaymentStatus.PARTIALLY_REFUNDED,
      PaymentStatus.PENDING,
      PaymentStatus.FAILED,
      PaymentStatus.REVERSED,
    ].map((status) => {
      const row = statusRow(status);
      return {
        status,
        count: row.count,
        amount: moneyRef(row.netAmountPaise),
        netAmount: moneyRef(row.netAmountPaise),
      };
    }),
  };

  const includeCharts =
    query.includeCharts === "true" || query.includeCharts === true;
  if (includeCharts) {
    const modeSeries = byMode
      .filter((row) => row.count > 0)
      .map((row) => ({
        x: row.label,
        y: row.amount.amountPaise,
        yDisplay: row.amount.amountDisplay,
        modeKey: row.mode,
      }));
    summary.charts = {
      modeDistribution: {
        chartType: "donut",
        title: "Filtered payments by mode",
        yAxis: { type: "currency", label: "Amount" },
        series: [{ key: "PAYMENT_MODE", name: "Amount", data: modeSeries }],
      },
    };
  }

  return summary;
}

const sourceFor = (req) =>
  req.baseUrl.includes("/staff")
    ? PaymentSource.STAFF_APP
    : req.baseUrl.includes("/app")
      ? PaymentSource.CUSTOMER_APP
      : PaymentSource.PORTAL;

function checkAmount(quote, amountPaise) {
  if (!quote.payable) {
    throw errors.business(
      "CURRENT_CYCLE_CAP_REACHED",
      "The current cycle's payment capacity has been fully used.",
      {
        targetCycle: quote.targetCycle,
        currentCycleCapPaise: quote.capPaise ?? quote.maxPayablePaise ?? 0,
        confirmedThisCyclePaise: quote.paidPaise ?? 0,
        remainingThisCyclePaise: quote.remainingPaise ?? 0,
        positionVersion: quote.positionVersion,
      },
    );
  }
  if (amountPaise < quote.minPayablePaise)
    throw errors.business(
      "AMOUNT_BELOW_MINIMUM",
      "The payment is below the allowed amount.",
      quote,
    );
  if (amountPaise > quote.maxPayablePaise)
    throw errors.business(
      "AMOUNT_ABOVE_MAXIMUM",
      "The payment exceeds the allowed amount.",
      quote,
    );
  if (
    quote.allowedAmountsPaise?.length &&
    !quote.allowedAmountsPaise.includes(amountPaise)
  ) {
    throw errors.business(
      "INVALID_PAYMENT_AMOUNT",
      "This payment amount is not allowed for the current installment schedule.",
      { allowedAmountsPaise: quote.allowedAmountsPaise },
    );
  }
  if (
    quote.maxPaymentPerTransactionPaise != null &&
    amountPaise > quote.maxPaymentPerTransactionPaise
  ) {
    throw errors.business(
      "AMOUNT_ABOVE_MAXIMUM",
      "The payment exceeds the per-transaction limit for this plan.",
      quote,
    );
  }
  if (
    quote.paymentIncrementPaise > 1 &&
    amountPaise % quote.paymentIncrementPaise !== 0 &&
    !(
      (quote.allowFinalRemainderBelowMinimum || quote.finalRemainderBelowMinimum) &&
      amountPaise === quote.maxPayablePaise
    )
  ) {
    throw errors.business(
      "AMOUNT_NOT_MULTIPLE",
      `The payment must be a multiple of ${quote.paymentIncrementPaise} paise.`,
      quote,
    );
  }
}

/** New capped-phase payments must not leave a leftover the plan would refuse as too small. */
export function assertNoStrandedCappedRemainder(quote, amountPaise) {
  if (quote?.phase !== "CAPPED" || quote.allowFinalRemainderBelowMinimum) return;
  const minimum = quote.phaseMinimumPaymentPaise;
  if (!(minimum > 0) || quote.capPaise == null) return;
  const open = quote.capPaise - (quote.paidPaise ?? 0) - (quote.reservedPaise ?? 0);
  const leftover = open - amountPaise;
  if (leftover > 0 && leftover < minimum) {
    const payAll = moneyRef(open).amountDisplay;
    const keep = moneyRef(minimum).amountDisplay;
    throw errors.business(
      "AMOUNT_LEAVES_SMALL_REMAINDER",
      `Pay ${payAll} to finish this month, or leave at least ${keep} for a later payment.`,
      { remainingThisCyclePaise: open, minimumPaymentPaise: minimum },
    );
  }
}

function checkNewPaymentAmount(quote, amountPaise) {
  checkAmount(quote, amountPaise);
  assertNoStrandedCappedRemainder(quote, amountPaise);
}

function readExpectedPositionVersion(body = {}) {
  if (body.expectedPositionVersion !== undefined)
    return body.expectedPositionVersion;
  if (body.positionVersion !== undefined) {
    logger.warn(
      { deprecatedField: "positionVersion" },
      "Deprecated positionVersion used; prefer expectedPositionVersion",
    );
    return body.positionVersion;
  }
  return undefined;
}

/** Capped phase: pending intents reduce remaining cycle capacity. Free window: per-tx max only. */
export function quoteAfterPendingIntentReservation(quote, reservedPaise = 0) {
  const reserved = reservedPaise ?? 0;
  if (quote.phase === "FLEXIBLE" && quote.model === "FLEXIBLE") {
    return { ...quote, reservedPaise: reserved };
  }
  const maxPayablePaise = Math.max(0, quote.maxPayablePaise - reserved);
  const remainingPaise =
    quote.remainingPaise != null
      ? Math.max(0, quote.remainingPaise - reserved)
      : maxPayablePaise;
  return {
    ...quote,
    reservedPaise: reserved,
    maxPayablePaise,
    remainingPaise,
    payable: maxPayablePaise > 0 && quote.payable !== false,
  };
}

/** Whether pending online intents block a concurrent manual (staff) payment for this quote. */
export async function sumPendingFlexibleIntentReservationPaise(tenantId, schemeId, targetCycle, session) {
  if (!targetCycle) return 0;
  const aggregate = PaymentIntent.aggregate([
    {
      $match: {
        tenantId,
        schemeId,
        targetCycle,
        status: PaymentIntentStatus.PENDING,
        reservationExpiresAt: { $gt: new Date() },
      },
    },
    { $group: { _id: null, amountPaise: { $sum: "$amountPaise" } } },
  ]);
  if (session) aggregate.session(session);
  const rows = await aggregate;
  return rows[0]?.amountPaise ?? 0;
}

/** Raw payableRange plus pending intent reservation (customer, staff, public links). */
export async function payableRangeWithReservations(req, schemeInput, options = {}) {
  const quote = await payableRange(req, schemeInput, options);
  const scheme = schemeInput ?? { _id: req.params?.schemeId, tenantId: req.auth?.tenantId };
  const schemeId = scheme._id ?? req.params?.schemeId ?? req.body?.schemeId;
  const tenantId = scheme.tenantId ?? req.auth?.tenantId;
  let adjusted = quote;
  // Customer quotes ignore holds: starting a new checkout supersedes the customer's own open ones.
  if (quote.targetCycle && quote.model === "FLEXIBLE" && schemeId && !options.ignoreOpenCheckouts) {
    const reservedPaise = await sumPendingFlexibleIntentReservationPaise(
      tenantId,
      schemeId,
      quote.targetCycle,
      options.session,
    );
    adjusted = quoteAfterPendingIntentReservation(quote, reservedPaise);
  }
  if (!tenantId || options.applyPhonePeCheckoutLimit !== true) {
    return adjusted;
  }
  return applyPhonePeCheckoutLimitToQuote(adjusted, tenantId);
}

/** Quote after flex reservation + PhonePe per-checkout ceiling (online validation). */
export async function sumPendingFlexibleIntentReservationsByTarget(tenantId, schemeIds) {
  if (!schemeIds?.length) return new Map();
  const now = new Date();
  const rows = await PaymentIntent.aggregate([
    {
      $match: {
        tenantId,
        schemeId: { $in: schemeIds },
        status: PaymentIntentStatus.PENDING,
        reservationExpiresAt: { $gt: now },
      },
    },
    {
      $group: {
        _id: { schemeId: "$schemeId", targetCycle: "$targetCycle" },
        amountPaise: { $sum: "$amountPaise" },
      },
    },
  ]);
  const map = new Map();
  for (const row of rows) {
    map.set(`${row._id.schemeId}:${row._id.targetCycle}`, row.amountPaise);
  }
  return map;
}

/** Staff/agent lists: payable-range-aligned collect preview (batched pending-intent lookup). */
export async function buildAgentCollectPreviews(tenantId, schemes) {
  if (!schemes?.length) return new Map();
  const flexIds = schemes
    .filter((row) => row.paymentPattern === "FLEXIBLE")
    .map((row) => row._id);
  const reservationMap = await sumPendingFlexibleIntentReservationsByTarget(tenantId, flexIds);
  const {
    payableRange,
    schemeAgentCollectPreview,
    applyQuoteToAgentCollectPreview,
  } = await import("./scheme.service.js");
  const pairs = await Promise.all(
    schemes.map(async (scheme) => {
      const fakeReq = {
        auth: { tenantId },
        params: { schemeId: scheme._id },
        query: {},
        body: {},
      };
      try {
        let quote = await payableRange(fakeReq, scheme);
        if (scheme.paymentPattern === "FLEXIBLE" && quote.targetCycle) {
          const reserved =
            reservationMap.get(`${scheme._id}:${quote.targetCycle}`) ?? 0;
          quote = quoteAfterPendingIntentReservation(quote, reserved);
        }
        return [scheme._id, applyQuoteToAgentCollectPreview(scheme, quote)];
      } catch {
        return [scheme._id, schemeAgentCollectPreview(scheme)];
      }
    }),
  );
  return new Map(pairs);
}

export async function payableQuoteForOnlineCheckout(quote, tenantId, { schemeId, reservedPaise, session } = {}) {
  let adjusted = quote;
  if (quote?.model === "FLEXIBLE" && quote?.targetCycle && schemeId) {
    const reserved =
      reservedPaise
      ?? (await sumPendingFlexibleIntentReservationPaise(
        tenantId,
        schemeId,
        quote.targetCycle,
        session,
      ));
    adjusted = quoteAfterPendingIntentReservation(quote, reserved);
  }
  return applyPhonePeCheckoutLimitToQuote(adjusted, tenantId);
}

/** Re-reserve flex enrol checkout when idempotent replay references a dead intent/payment. */
export async function repairEnrolFlexCheckoutReservation(req, enrolled, reserved) {
  const intentId = reserved?.intent?._id;
  if (!intentId) return reserved;
  const intent = await PaymentIntent.findById(intentId).lean();
  const payment = reserved.paymentId
    ? await Payment.findById(reserved.paymentId).lean()
    : intent?.paymentId
      ? await Payment.findById(intent.paymentId).lean()
      : null;
  const intentAlive =
    intent?.status === PaymentIntentStatus.PENDING
    && intent.reservationExpiresAt > new Date();
  const paymentAlive = payment?.status === PaymentStatus.PENDING;
  if (intentAlive && paymentAlive) return reserved;

  const schemeId = enrolled._id ?? enrolled.id;
  const scheme = await Scheme.findOne({
    _id: schemeId,
    tenantId: req.auth.tenantId,
    customerId: req.auth.id,
    status: SchemeStatus.PENDING_PAYMENT,
  }).lean();
  if (!scheme) return reserved;

  const quoteReq = {
    auth: req.auth,
    params: { schemeId },
    query: {},
    body: {},
    scope: { tenantId: req.auth.tenantId, customerId: req.auth.id },
  };
  const quote = await payableRangeWithReservations(quoteReq, scheme, {
    applyPhonePeCheckoutLimit: true,
  });
  const payReq = {
    auth: req.auth,
    scope: { tenantId: req.auth.tenantId, customerId: req.auth.id },
    params: { schemeId },
    body: {
      schemeId,
      amountPaise:
        Number(reserved.intent?.amountPaise) || Number(scheme.installmentAmountPaise),
      targetCycle: quote.targetCycle ?? reserved.intent?.targetCycle,
      expectedPositionVersion: quote.positionVersion ?? scheme.positionVersion ?? 0,
      redirectUrl: req.body?.redirectUrl,
    },
  };
  return withTransaction((session) => reservePaymentIntentInSession(session, payReq));
}

export async function rollbackFailedPaymentIntentReservation(reserved, error) {
  const schemeId = reserved.intent?.schemeId;
  if (!reserved?.intent?._id || !reserved?.paymentId || !schemeId) return;
  await withTransaction(async (session) => {
    await PaymentIntent.updateOne(
      { _id: reserved.intent._id, status: PaymentIntentStatus.PENDING },
      { $set: { status: PaymentIntentStatus.FAILED }, $inc: { version: 1 } },
      { session },
    );
    await Payment.updateOne(
      { _id: reserved.paymentId, status: PaymentStatus.PENDING },
      {
        $set: {
          status: PaymentStatus.FAILED,
          providerPayload: { initiationError: error?.message ?? "INITIATION_FAILED" },
        },
      },
      { session },
    );
    await Scheme.updateOne(
      { _id: schemeId },
      { $inc: { positionVersion: 1, version: 1 } },
      { session },
    );
  });
}

export function flexibleOnlineReservationBlocksManualPayment(quote, reservedPaise, amountPaise) {
  if (quote?.phase === "FLEXIBLE" && quote?.model === "FLEXIBLE") {
    return false;
  }
  const adjusted = quoteAfterPendingIntentReservation(quote, reservedPaise ?? 0);
  return amountPaise > adjusted.maxPayablePaise;
}

function assertExpectedPositionVersion(scheme, quote, body) {
  if (scheme.paymentPattern !== "FLEXIBLE") return;
  let expected = readExpectedPositionVersion(body);
  if (expected === undefined && quote?.positionVersion !== undefined) {
    expected = quote.positionVersion;
  }
  if (expected === undefined)
    throw errors.validation([
      {
        field: "expectedPositionVersion",
        message: "expectedPositionVersion is required for flexible schemes.",
      },
    ]);
  if (
    quote?.positionVersion !== undefined &&
    expected !== quote.positionVersion
  ) {
    throw new AppError(
      "PAYMENT_POSITION_CHANGED",
      "The payable position changed. Request a fresh quote.",
      409,
      quote,
    );
  }
}

/**
 * A customer starting a new checkout replaces their own unpaid checkouts for the same cycle, so
 * abandoned PhonePe pages do not use up the per-cycle payment count or the cycle's capacity.
 * Staff holds are left alone. A late success on a replaced checkout is still recorded by finalize.
 */
async function supersedeOpenCustomerFlexibleCheckouts({ req, scheme, targetCycle, session }) {
  if (req.auth?.type !== "CUSTOMER") return 0;
  const intents = await PaymentIntent.find({
    tenantId: scheme.tenantId,
    schemeId: scheme._id,
    targetCycle,
    status: PaymentIntentStatus.PENDING,
    reservationExpiresAt: { $gt: new Date() },
    paymentId: { $ne: null },
  }).session(session).lean();
  if (!intents.length) return 0;
  const payments = await Payment.find({
    tenantId: scheme.tenantId,
    _id: { $in: intents.map((row) => row.paymentId) },
    status: PaymentStatus.PENDING,
    source: PaymentSource.CUSTOMER_APP,
  }).select("_id providerPayload").session(session).lean();
  const byId = new Map(payments.map((row) => [String(row._id), row]));
  let released = 0;
  for (const intent of intents) {
    const payment = byId.get(String(intent.paymentId));
    if (!payment) continue;
    const updated = await PaymentIntent.updateOne(
      { _id: intent._id, tenantId: scheme.tenantId, status: PaymentIntentStatus.PENDING },
      { $set: { status: PaymentIntentStatus.EXPIRED }, $inc: { version: 1 } },
    ).session(session);
    if (!updated.modifiedCount) continue;
    released += 1;
    await Payment.updateOne(
      { _id: payment._id, tenantId: scheme.tenantId, status: PaymentStatus.PENDING },
      {
        $set: {
          status: PaymentStatus.FAILED,
          providerPayload: {
            ...(payment.providerPayload ?? {}),
            cancellationReason: "SUPERSEDED_BY_NEW_CHECKOUT",
          },
        },
      },
    ).session(session);
  }
  return released;
}

async function assertMaxPaymentsPerCycle({ scheme, targetCycle, session }) {
  const maxPayments =
    scheme.planSnapshot?.flexibleRules?.flexiblePhase?.maxPaymentsPerCycle;
  if (!maxPayments || scheme.paymentPattern !== "FLEXIBLE") return;
  // Partial refunds still consume the slot (payment was recorded in-cycle).
  const confirmed = await Payment.countDocuments({
    tenantId: scheme.tenantId,
    schemeId: scheme._id,
    targetCycle,
    status: { $in: [...NET_COLLECTION_PAYMENT_STATUSES] },
  }).session(session);
  const openIntents = await PaymentIntent.countDocuments({
    tenantId: scheme.tenantId,
    schemeId: scheme._id,
    targetCycle,
    status: PaymentIntentStatus.PENDING,
    reservationExpiresAt: { $gt: new Date() },
  }).session(session);
  if (confirmed + openIntents >= maxPayments)
    throw errors.business(
      "PAYMENT_COUNT_LIMIT_REACHED",
      "The maximum number of payments for this cycle has been reached.",
    );
}

/** Allocates inside the caller Mongo session — rolled back if the payment transaction aborts (no gapless guarantee across failed txns). */
async function nextReceipt(tenantId, session) {
  const year = new Date().getFullYear();
  const number = await nextSequence(tenantId, `receipt:${year}`, session);
  return `RCP-${year}-${String(number).padStart(7, "0")}`;
}
/**
 * PhonePe account for a pending gateway payment. The account is stamped on the payment row
 * before PhonePe is called, so every later status check and refund asks the same merchant.
 * A row that already has a key (a reopened or retried checkout) keeps it.
 */
async function gatewayCredentialsForPendingPayment(tenantId, paymentId) {
  const { loadTenantWithGatewaySecrets, accountKeyForBranch, credentialsForAccountKey } =
    await import("../lib/phonepe-gateway-account.js");
  const tenant = await loadTenantWithGatewaySecrets(tenantId);
  let payment = paymentId
    ? await Payment.findOne({ _id: paymentId, tenantId }).select("branchId gatewayAccountKey").lean()
    : null;
  if (payment && !payment.gatewayAccountKey) {
    await Payment.updateOne(
      { _id: payment._id, tenantId, gatewayAccountKey: { $in: [null, ""] } },
      { $set: { gatewayAccountKey: accountKeyForBranch(tenant, payment.branchId) } },
    );
    payment = await Payment.findOne({ _id: payment._id, tenantId }).select("branchId gatewayAccountKey").lean();
  }
  return credentialsForAccountKey(tenant, payment?.gatewayAccountKey) ?? {};
}

/**
 * PhonePe account for a payment link, which has no payment row until PhonePe answers.
 * The key is saved on the link first (a retry reuses it), and the caller copies it to the payment.
 */
async function gatewayAccountForLink(link) {
  const { loadTenantWithGatewaySecrets, accountKeyForBranch, credentialsForAccountKey } =
    await import("../lib/phonepe-gateway-account.js");
  const tenant = await loadTenantWithGatewaySecrets(link.tenantId);
  let accountKey = link.gatewayAccountKey;
  if (!accountKey) {
    accountKey = accountKeyForBranch(tenant, link.branchId);
    await PaymentLink.updateOne(
      { _id: link._id, tenantId: link.tenantId, gatewayAccountKey: { $in: [null, ""] } },
      { $set: { gatewayAccountKey: accountKey } },
    );
    const fresh = await PaymentLink.findById(link._id).select("gatewayAccountKey").lean();
    accountKey = fresh?.gatewayAccountKey ?? accountKey;
  }
  return { accountKey, credentials: credentialsForAccountKey(tenant, accountKey) ?? {} };
}

async function applyPhonePeCheckoutLimitToQuote(quote, tenantId) {
  if (!quote || !tenantId) return quote;
  return clampPayableQuoteToPhonePe(quote);
}

/** In mock provider mode, simulate webhook completion when the customer polls status. */
export async function maybeCompleteMockGatewayPayment({
  tenantId,
  link,
  intent,
  payment,
}) {
  if (
    env.PROVIDER_MODE !== "mock" ||
    !payment ||
    payment.status !== PaymentStatus.PENDING
  ) {
    return payment;
  }
  const source = intent ?? link;
  if (!source) return payment;

  const { finalizeGatewaySuccess } =
    await import("./finalize-gateway-success.service.js");
  const reference = intent?._id ?? link?._id;
  const providerTransactionId =
    payment.providerTransactionId ?? `mock_${payment._id}`;
  await finalizeGatewaySuccess({
    tenantId,
    reference,
    transactionId: providerTransactionId,
    amountPaise: source.amountPaise,
    providerPayload: { mode: "mock", simulated: true },
    webhookEventId: `mock_${payment._id}`,
    intent,
    link,
  });

  return Payment.findById(payment._id).lean();
}

export async function recordPayment(req, override = {}) {
  const { rejectClientReferenceDateFields } =
    await import("../lib/payment-reference-date-override.js");
  rejectClientReferenceDateFields(req);
  if (
    !override.gateway &&
    !Object.values(ManualPaymentMode).includes(req.body.mode)
  )
    throw new AppError(
      "MANUAL_GATEWAY_PAYMENT_NOT_ALLOWED",
      "Online gateway and legacy modes cannot be recorded manually.",
      422,
    );
  if (override.session) {
    return recordPaymentInSession(override.session, req, override);
  }
  return withTransaction((session) =>
    recordPaymentInSession(session, req, override),
  );
}

async function recordPaymentInSession(session, req, override) {
  const scheme = await Scheme.findOne({
    _id: req.body.schemeId,
    tenantId: req.auth.tenantId,
  }).session(session);
  if (!scheme) throw errors.notFound("Scheme");
  const gatewayLateSuccess =
    override.lateSuccess ||
    (override.gateway && scheme.status === SchemeStatus.ENROLMENT_EXPIRED);
  await assertStaffCanAccessScheme(req, scheme, session);
  const customerRow = await Customer.findOne({
    _id: scheme.customerId,
    tenantId: scheme.tenantId,
  })
    .select("branchId")
    .session(session)
    .lean();
  const paymentBranchId = resolvePaymentBranchId(req, scheme, customerRow);
  let quote;
  try {
    const { resolveInternalPayableReferenceDate } =
      await import("../lib/payment-reference-date-override.js");
    const referenceDate = resolveInternalPayableReferenceDate(override);
    quote =
      scheme.paymentPattern === "FLEXIBLE"
        ? await payableRangeWithReservations(req, scheme.toObject(), {
            referenceDate,
            session,
            applyPhonePeCheckoutLimit: false,
          })
        : await payableRange(req, scheme.toObject(), { referenceDate });
  } catch (error) {
    if (!gatewayLateSuccess) throw error;
    quote = null;
  }
  if (!override.gateway && scheme.paymentPattern === "FIXED") {
    const { fixedPaymentTestHookBeforeManualFixedReservationGate } =
      await import("../lib/fixed-payment-test-hooks.js");
    await fixedPaymentTestHookBeforeManualFixedReservationGate();
    const {
      sumActiveFixedReservationPaise,
      assertNoBlockingFixedReservations,
    } = await import("../lib/fixed-payment-reservation.js");
    const blocking = await sumActiveFixedReservationPaise(
      scheme.tenantId,
      scheme._id,
    );
    assertNoBlockingFixedReservations(
      blocking,
      "Cancel pending payment links before recording a manual fixed payment.",
    );
  }
  if (
    override.gateway &&
    scheme.paymentPattern === "FIXED" &&
    override.fixedReservationIntent
  ) {
    const { fixedReservationConsumable } =
      await import("../lib/fixed-payment-reservation.js");
    const consumable = fixedReservationConsumable(
      override.fixedReservationIntent,
      scheme.toObject(),
      scheme.planSnapshot?.paymentRules ?? {},
    );
    if (
      !consumable.ok ||
      Number(req.body.amountPaise) !==
        Number(override.fixedReservationIntent.amountPaise)
    ) {
      override._forceUnallocatedFixedGateway = {
        reason: consumable.reason ?? "RESERVATION_AMOUNT_MISMATCH",
      };
      quote = null;
    } else {
      quote = consumable.quote;
      req.body.expectedVersion =
        override.fixedReservationIntent.positionVersion;
    }
  }
  if (quote?.targetCycle) req.body.targetCycle = quote.targetCycle;
  if (quote) {
    try {
      if (override.gateway) checkAmount(quote, req.body.amountPaise);
      else checkNewPaymentAmount(quote, req.body.amountPaise);
    } catch (error) {
      if (!gatewayLateSuccess) throw error;
      quote = null;
    }
  }
  if (
    !gatewayLateSuccess &&
    quote?.expectedVersion &&
    req.body.expectedVersion &&
    quote.expectedVersion !== req.body.expectedVersion
  )
    throw new AppError(
      "VERSION_CONFLICT",
      "The payable position changed. Refresh and try again.",
      409,
    );
  if (
    override.gateway &&
    quote?.positionVersion !== undefined &&
    scheme.paymentPattern === "FLEXIBLE"
  ) {
    // PhonePe already captured this checkout. A later intent may have moved the quote version.
    req.body.expectedPositionVersion = quote.positionVersion;
  }
  if (!gatewayLateSuccess && quote)
    assertExpectedPositionVersion(scheme, quote, req.body);
  if (!gatewayLateSuccess && quote && scheme.paymentPattern === "FLEXIBLE")
    await assertMaxPaymentsPerCycle({
      scheme,
      targetCycle: req.body.targetCycle,
      session,
    });
  const scheduledGoldFunding = Boolean(scheme.planSnapshot?.oneTimeRules);
  let rate;
  let weightMg = 0;
  if (scheme.valueBasis === ValueBasis.GOLD_WEIGHT) {
    const goldRules = scheme.planSnapshot?.goldRules ?? {};
    const reservedRate =
      (scheme.collectionFrequency || scheduledGoldFunding) && override.gateway
        ? override.fixedReservationIntent?.collectionRatePerGramPaise
        : undefined;
    rate = reservedRate
      ? { ratePerGramPaise: reservedRate }
      : await currentGoldRate(
          {
            tenantId: scheme.tenantId,
            branchId: paymentBranchId ?? scheme.branchId,
          },
          today(),
        );
    if (
      !rate &&
      (!(scheme.collectionFrequency || scheduledGoldFunding) ||
        !override.gateway)
    ) {
      throw errors.business(
        "GOLD_RATE_NOT_SET",
        "Today's 22K gold rate must be set before accepting this payment.",
      );
    }
    if (rate?.purity && rate.purity !== "22K") {
      throw errors.business(
        "GOLD_PURITY_NOT_SUPPORTED",
        "Only 22K gold rates can be used for payments.",
      );
    }
    if (rate)
      weightMg = collectionPaymentWeightMg(
        req.body.amountPaise,
        rate.ratePerGramPaise,
        goldRules,
      );
    if (
      !(weightMg > 0) &&
      (scheme.collectionFrequency || scheduledGoldFunding) &&
      override.gateway
    ) {
      override._forceUnallocatedFixedGateway ??= {
        reason: rate ? "GOLD_WEIGHT_ROUNDS_TO_ZERO" : "GOLD_RATE_NOT_SET",
      };
      quote = null;
    } else if (!(weightMg > 0)) {
      throw errors.business(
        "GOLD_WEIGHT_ROUNDS_TO_ZERO",
        "This payment amount rounds to zero gold weight at the current rate.",
      );
    }
  }
  let payment;
  if (override.existingPaymentId) {
    payment = await Payment.findOne({
      _id: override.existingPaymentId,
      tenantId: scheme.tenantId,
      status: {
        $in: gatewayLateSuccess
          ? [PaymentStatus.PENDING, PaymentStatus.FAILED]
          : [PaymentStatus.PENDING],
      },
    }).session(session);
    if (!payment)
      throw new AppError(
        "PAYMENT_ALREADY_RECORDED",
        "This gateway attempt is no longer pending.",
        409,
      );
    // PERF(audit): single counter per tenant/year serializes concurrent payments under load — see audit doc
    payment.receiptNumber = await nextReceipt(scheme.tenantId, session);
    payment.status = quote
      ? PaymentStatus.SUCCESS
      : PaymentStatus.UNALLOCATED_PENDING_REVIEW;
    payment.allocatedAmountPaise = quote ? req.body.amountPaise : 0;
    payment.weightMg = weightMg;
    payment.ratePerGramPaise = rate?.ratePerGramPaise ?? 0;
    payment.targetCycle = req.body.targetCycle;
    if (override.providerTransactionId)
      payment.providerTransactionId = override.providerTransactionId;
    payment.providerPayload = override.providerPayload;
    payment.paidAt = override.paidAt ?? new Date();
    payment.isLateSuccess = Boolean(gatewayLateSuccess);
    payment.lateSuccessDetectedVia = override.lateSuccessDetectedVia;
    payment.gatewayCompletedAt = override.gatewayCompletedAt;
    payment.delayMinutes = gatewayLateSuccess
      ? Math.max(
          0,
          Math.floor(
            ((override.paidAt ?? new Date()) - payment.createdAt) / 60_000,
          ),
        )
      : 0;
    payment.requiresReview = !quote;
    payment.reviewReason = !quote
      ? ((scheme.collectionFrequency
          ? override._forceUnallocatedFixedGateway?.reason
          : undefined) ?? "NO_PAYABLE_POSITION_AVAILABLE")
      : undefined;
    await payment.save({ session });
    gatewayTxFaultCheckpoint("recordPayment:payment-saved");
  } else {
    const unallocatedCollection = Boolean(
      (scheme.collectionFrequency || scheduledGoldFunding) &&
      override.gateway &&
      !quote,
    );
    const paymentDoc = {
      _id: createId("payment"),
      tenantId: scheme.tenantId,
      branchId: paymentBranchId,
      schemeId: scheme._id,
      customerId: scheme.customerId,
      receiptNumber: await nextReceipt(scheme.tenantId, session),
      amountPaise: req.body.amountPaise,
      allocatedAmountPaise: unallocatedCollection ? 0 : req.body.amountPaise,
      weightMg,
      ratePerGramPaise: rate?.ratePerGramPaise ?? 0,
      mode: override.gateway ? PaymentMode.ONLINE_GATEWAY : req.body.mode,
      status: unallocatedCollection
        ? PaymentStatus.UNALLOCATED_PENDING_REVIEW
        : PaymentStatus.SUCCESS,
      ...(unallocatedCollection
        ? {
            requiresReview: true,
            reviewReason:
              override._forceUnallocatedFixedGateway?.reason ??
              "NO_PAYABLE_POSITION_AVAILABLE",
          }
        : {}),
      source: override.source ?? sourceFor(req),
      reference: req.body.reference ?? undefined,
      remarks: req.body.remarks ?? undefined,
      collectedBy: req.auth.id,
      targetCycle: req.body.targetCycle ?? undefined,
      providerPayload: override.providerPayload,
      paidAt: override.paidAt ?? new Date(),
    };
    if (override.gateway && override.gatewayAccountKey)
      paymentDoc.gatewayAccountKey = override.gatewayAccountKey;
    if (override.providerTransactionId)
      paymentDoc.providerTransactionId = override.providerTransactionId;
    payment = (await Payment.create([paymentDoc], { session }))[0];
    gatewayTxFaultCheckpoint("recordPayment:payment-saved");
  }
  const type = !quote
    ? LedgerEntryType.UNALLOCATED_PAYMENT
    : scheme.paymentPattern === "FLEXIBLE" &&
        scheme.flexiblePhase === "FLEXIBLE"
      ? LedgerEntryType.FREE_WINDOW_PAYMENT
      : LedgerEntryType.INSTALLMENT_PAYMENT;
  const sequence = await nextSchemeLedgerSequence(
    scheme.tenantId,
    scheme._id,
    session,
  );
  await LedgerEntry.create(
    [
      {
        _id: createId("ledger"),
        tenantId: scheme.tenantId,
        branchId: paymentBranchId,
        schemeId: scheme._id,
        customerId: scheme.customerId,
        paymentId: payment._id,
        type,
        sequence,
        amountPaise: payment.amountPaise,
        weightMg,
        ratePerGramPaise: rate?.ratePerGramPaise ?? 0,
        cycle: req.body.targetCycle,
        actorType: override.actorType ?? "USER",
        actorId: req.auth.id,
        description: "Scheme contribution",
      },
    ],
    { session },
  );
  gatewayTxFaultCheckpoint("recordPayment:ledger-created");
  if (quote && scheme.paymentPattern === "FIXED") {
    const { fixedPaymentTestHookBeforeFixedSchemeCommit } =
      await import("../lib/fixed-payment-test-hooks.js");
    await fixedPaymentTestHookBeforeFixedSchemeCommit();
    const { allocateFixedPaymentToInstallments } =
      await import("../lib/fixed-payment-policy.js");
    allocateFixedPaymentToInstallments(
      scheme,
      payment.amountPaise,
      scheme.planSnapshot?.paymentRules ?? {},
    );
    if (
      scheme.status === SchemeStatus.DEFAULTED &&
      !(scheme.installments ?? []).some((row) => row.status === "OVERDUE")
    ) {
      scheme.status = SchemeStatus.ACTIVE;
    }
  } else if (quote) {
    const cycleKey =
      req.body.targetCycle ?? new Date().toISOString().slice(0, 7);
    const cycle = scheme.cycles.find((row) => row.cycle === cycleKey);
    if (cycle) {
      cycle.paidPaise += payment.amountPaise;
      cycle.remainingPaise = Math.max(0, cycle.capPaise - cycle.paidPaise);
      cycle.status =
        cycle.remainingPaise === 0 && cycle.capPaise > 0
          ? "PAID"
          : "PARTIALLY_PAID";
    }
    scheme.positionVersion += 1;
  }
  scheme.version += 1;
  await scheme.save({ session });
  gatewayTxFaultCheckpoint("recordPayment:scheme-saved");
  if (
    quote &&
    payment.status === PaymentStatus.SUCCESS &&
    !override.skipActivation
  ) {
    const { activateSchemeAfterAllocatedFirstPayment } =
      await import("../lib/scheme-activation.js");
    await activateSchemeAfterAllocatedFirstPayment({
      scheme,
      payment,
      session,
      req,
    });
  }
  if (
    gatewayLateSuccess &&
    payment.status === PaymentStatus.UNALLOCATED_PENDING_REVIEW
  ) {
    const { recordLateSuccessOnExpiredEnrolment } =
      await import("../lib/late-enrolment-payment-review.js");
    await recordLateSuccessOnExpiredEnrolment({
      session,
      tenantId: scheme.tenantId,
      scheme,
      payment,
    });
  }
  if (
    payment.status === PaymentStatus.UNALLOCATED_PENDING_REVIEW &&
    override._forceUnallocatedFixedGateway
  ) {
    const { recordStaleFixedReservationGatewaySuccess } =
      await import("../lib/fixed-payment-reservation.js");
    await recordStaleFixedReservationGatewaySuccess({
      session,
      tenantId: scheme.tenantId,
      scheme,
      payment,
      reason: override._forceUnallocatedFixedGateway.reason,
    });
  }
  await OutboxEvent.create(
    [
      {
        tenantId: scheme.tenantId,
        topic: "payment.succeeded",
        key: payment._id,
        payload: {
          paymentId: payment._id,
          customerId: scheme.customerId,
          schemeId: scheme._id,
          branchId: payment.branchId ?? scheme.branchId,
        },
      },
    ],
    { session },
  );
  gatewayTxFaultCheckpoint("recordPayment:outbox-created");
  const auditEventId = await writeAudit({
    req,
    action: "PAYMENT_RECORDED",
    entityType: AuditEntityType.PAYMENT,
    entityId: payment._id,
    after: payment.toObject(),
    actorType: override.actorType,
    session,
  });
  gatewayTxFaultCheckpoint("recordPayment:audit-written");
  return {
    ...payment.toObject(),
    auditEventId,
    schemeVersion: scheme.version,
    positionVersion: scheme.positionVersion,
  };
}
export async function listPayments(req) {
  const filters = {};
  for (const key of [
    "status",
    "mode",
    "source",
    "schemeId",
    "customerId",
    "collectedBy",
  ])
    if (req.query[key]) filters[key] = req.query[key];
  // Which PhonePe merchant account took it ("MAIN" also matches older rows with no key).
  if (req.query.gatewayAccountKey) {
    filters.gatewayAccountKey = gatewayAccountKeyFilter(String(req.query.gatewayAccountKey));
  }
  if (req.auth?.role === TenantRole.COLLECTION_AGENT && !filters.collectedBy) {
    Object.assign(filters, await agentCollectedPaymentMatch(req));
  }
  if (
    String(req.originalUrl ?? "").includes("/cash/collections") &&
    !filters.mode
  ) {
    filters.mode = PaymentMode.CASH;
  }
  if (req.query.isLateSuccess === "true" || req.query.isLateSuccess === true)
    filters.isLateSuccess = true;
  Object.assign(filters, dateMatch("paidAt", req.query));
  const scope = await paymentListScope(req);

  const pattern = searchRegex(req.query.q);
  if (pattern) {
    const matchedCustomers = await Customer.find({
      tenantId: req.auth.tenantId,
      ...(scope.branchId ? { branchId: scope.branchId } : {}),
      $or: [
        { name: pattern },
        { mobile: pattern },
        { customerNumber: pattern },
      ],
    })
      .select("_id")
      .lean();
    const exactId = String(req.query.q ?? "").trim();
    const searchOr = [
      { receiptNumber: pattern },
      { customerId: { $in: matchedCustomers.map((row) => row._id) } },
      // PhonePe ids a customer or PhonePe support quotes: exact match (indexed).
      ...(exactId.length >= 6
        ? [
            { providerTransactionId: { $eq: exactId, $type: "string", $gt: "" } },
            { gatewayMerchantOrderId: { $eq: exactId, $type: "string" } },
          ]
        : []),
    ];
    if (filters.$or) {
      filters.$and = [{ $or: filters.$or }, { $or: searchOr }];
      delete filters.$or;
    } else {
      filters.$or = searchOr;
    }
  }

  const result = await paginate(Payment, {
    scope,
    filters,
    cursor: req.query.cursor,
    limit: req.query.limit,
    sort: req.query.sort ?? "paidAt:desc",
  });
  const includeSummary =
    req.query.includeSummary === "true" || req.query.includeSummary === true;
  if (includeSummary) {
    result.meta = {
      ...result.meta,
      summary: await paymentListSummary(req, filters, req.query),
    };
  }
  if (!result.data.length) return result;
  result.data = await enrichPaymentRows(req.auth.tenantId, result.data);
  return result;
}

async function enrichPaymentRows(tenantId, rows) {
  if (!rows.length) return [];
  const customerIds = [
    ...new Set(rows.map((row) => row.customerId).filter(Boolean)),
  ];
  const schemeIds = [
    ...new Set(rows.map((row) => row.schemeId).filter(Boolean)),
  ];
  const branchIds = [
    ...new Set(
      rows
        .flatMap((row) => [row.branchId, parseGatewayAccountKey(row.gatewayAccountKey).branchId])
        .filter(Boolean),
    ),
  ];
  const staffIds = [
    ...new Set(rows.map((row) => row.collectedBy).filter(Boolean)),
  ];
  const [customers, schemes, branchMap, staffMap] = await Promise.all([
    Customer.find({ _id: { $in: customerIds } })
      .select("_id name mobile customerNumber")
      .lean(),
    Scheme.find({ _id: { $in: schemeIds } })
      .select(
        "_id enrollmentNumber planSnapshot paymentPattern valueBasis status",
      )
      .lean(),
    loadBranchMap(tenantId, branchIds),
    loadUserMap(staffIds),
  ]);
  const customerMap = new Map(customers.map((row) => [row._id, row]));
  const schemeMap = new Map(schemes.map((row) => [row._id, row]));
  const branchNames = new Map([...branchMap].map(([id, branch]) => [id, branch?.name]));
  return rows.map((row) => {
    const customer = customerMap.get(row.customerId);
    const scheme = schemeMap.get(row.schemeId);
    const collector = staffMap.get(row.collectedBy);
    const netFields = paymentNetMoneyRefs(row);
    const { providerPayload: _raw, ...rest } = row;
    return {
      ...rest,
      ...netFields,
      gateway: paymentGatewayDto(row, branchNames),
      amount: { amountPaise: netFields.netAmountPaise },
      grossAmount: moneyRef(netFields.grossAmountPaise),
      refundedAmount: moneyRef(netFields.refundedAmountPaise),
      netAmount: moneyRef(netFields.netAmountPaise),
      goldAccrual: paymentGoldAccrualDto(row),
      customer: customer
        ? {
            _id: customer._id,
            id: customer._id,
            name: customer.name,
            mobile: customer.mobile,
            customerNumber: customer.customerNumber,
          }
        : undefined,
      scheme: scheme
        ? {
            _id: scheme._id,
            id: scheme._id,
            enrollmentNumber: scheme.enrollmentNumber,
            planName:
              scheme.planSnapshot?.displayName ??
              scheme.planSnapshot?.name ??
              scheme.enrollmentNumber,
            paymentPattern: scheme.paymentPattern,
            valueBasis: scheme.valueBasis,
            status: scheme.status,
          }
        : undefined,
      branch: branchDto(branchMap.get(row.branchId)),
      collectedBy: userDto(collector) ?? row.collectedBy,
    };
  });
}

export async function getPayment(req) {
  const scope = await paymentListScope(req);
  const attribution =
    req.auth?.role === TenantRole.COLLECTION_AGENT
      ? await agentCollectedPaymentMatch(req)
      : {};
  const row = await Payment.findOne({
    ...scope,
    _id: req.params.paymentId,
    ...attribution,
  }).lean();
  if (!row) throw errors.notFound("Payment");
  const [payment] = await enrichPaymentRows(req.auth.tenantId, [row]);
  return payment;
}
export async function reversePayment(req) {
  return withTransaction(async (session) => {
    const payment = await Payment.findOne({
      _id: req.params.paymentId,
      ...req.scope,
    }).session(session);
    if (!payment) throw errors.notFound("Payment");
    if (payment.status !== PaymentStatus.SUCCESS)
      throw errors.business(
        "REVERSAL_NOT_ALLOWED",
        "Only successful payments can be reversed.",
      );
    if (
      payment.mode === PaymentMode.ONLINE_GATEWAY ||
      payment.mode === PaymentMode.LEGACY_ONLINE
    ) {
      throw errors.business(
        "GATEWAY_PAYMENT_USE_REFUND",
        payment.mode === PaymentMode.LEGACY_ONLINE
          ? "Legacy online payments cannot be reversed here. Use the supported reconciliation or provider refund path."
          : "Gateway payments must be refunded through the provider refund flow, not manual reversal.",
      );
    }
    const tenant = await Tenant.findById(payment.tenantId)
      .select("operations")
      .session(session)
      .lean();
    const windowHours = Number(
      tenant?.operations?.paymentReversalWindowHours ?? 48,
    );
    const paidAtMs = payment.paidAt ? new Date(payment.paidAt).getTime() : 0;
    if (paidAtMs && Date.now() - paidAtMs > windowHours * 3_600_000) {
      throw errors.business(
        "REVERSAL_WINDOW_EXPIRED",
        `Payments can only be reversed within ${windowHours} hours.`,
        { windowHours, paidAt: payment.paidAt },
      );
    }
    const scheme = await Scheme.findById(payment.schemeId).session(session);
    if (!scheme) throw errors.notFound("Scheme");
    if (scheme.planSnapshot?.schemePurchaseRules) {
      const { aggregateReservationNetSpend, loadSchemeReservations } =
        await import("../lib/ecommerce-scheme-net-spend.js");
      const reservations = await loadSchemeReservations(
        payment.tenantId,
        payment.schemeId,
      );
      const reserved = aggregateReservationNetSpend(reservations);
      if ((reserved.heldUnits ?? 0) > 0) {
        throw errors.business(
          "PAYMENT_REVERSAL_BLOCKED_BY_SHOP",
          "Shop orders are holding scheme balance. Wait for fulfilment or cancel reservations before reversing this payment.",
          {
            basis: reserved.basis,
            heldUnits: reserved.heldUnits,
          },
        );
      }
    }
    if (
      scheme.status === SchemeStatus.REDEEMED ||
      scheme.status === SchemeStatus.CLOSED_PREMATURE ||
      (scheme.status === SchemeStatus.MATURED &&
        !scheme.oneTimeGold &&
        !maturityGoldRules(scheme.planSnapshot))
    ) {
      throw errors.business(
        "REVERSAL_SCHEME_TERMINAL",
        "Payments on matured, redeemed, or closed schemes cannot be reversed here.",
        { schemeStatus: scheme.status },
      );
    }
    if (payment.mode === PaymentMode.CASH && payment.collectedBy) {
      await lockCashStaffCustody(session, {
        tenantId: payment.tenantId,
        branchId: payment.branchId,
        staffId: payment.collectedBy,
      });
      const balanceBefore = await cashBalance(
        {
          tenantId: payment.tenantId,
          branchId: payment.branchId,
          staffId: payment.collectedBy,
        },
        session,
      );
      const inHandAfter = balanceBefore.cashInHandPaise - payment.amountPaise;
      if (
        balanceBefore.cashPendingAcceptancePaise > 0 &&
        inHandAfter < balanceBefore.cashPendingAcceptancePaise
      ) {
        throw errors.business(
          "CASH_REVERSAL_BLOCKED_BY_PENDING_HANDOVER",
          "Reverse this collection after pending cash handovers are settled or cancelled.",
          balanceBefore,
        );
      }
    }
    const sequence = await nextSchemeLedgerSequence(
      payment.tenantId,
      payment.schemeId,
      session,
    );
    await LedgerEntry.create(
      [
        {
          _id: createId("ledger"),
          tenantId: payment.tenantId,
          branchId: payment.branchId,
          schemeId: payment.schemeId,
          customerId: payment.customerId,
          paymentId: payment._id,
          type: LedgerEntryType.REVERSAL,
          sequence,
          amountPaise: payment.amountPaise,
          weightMg: payment.weightMg,
          ratePerGramPaise: payment.ratePerGramPaise,
          cycle: payment.targetCycle,
          actorType: "USER",
          actorId: req.auth.id,
          reversalOf: payment._id,
          description: req.body.reason,
        },
      ],
      { session },
    );
    payment.status = PaymentStatus.REVERSED;
    payment.reversedAt = new Date();
    payment.reversedBy = req.auth.id;
    payment.reversalReason = req.body.reason;
    await payment.save({ session });
    const entries = await LedgerEntry.find({
      tenantId: payment.tenantId,
      schemeId: payment.schemeId,
    })
      .sort({ sequence: 1 })
      .session(session)
      .lean();
    rebuildSchemeProjection(scheme, entries);
    if (scheme.oneTimeGold) {
      await updateOneTimeGoldPeriods(scheme, {
        entries,
        session,
        adjustmentKey: `ONE_TIME_REVERSAL:${payment._id}`,
      });
      scheme.positionVersion += 1;
    } else if (
      maturityGoldRules(scheme.planSnapshot) &&
      scheme.status === SchemeStatus.MATURED
    ) {
      await adjustCollectionBonusAfterRefund(
        scheme,
        entries,
        `REVERSAL:${payment._id}`,
        session,
      );
      scheme.positionVersion += 1;
    }
    scheme.version += 1;
    await scheme.save({ session });
    let cashAdjustmentId;
    if (payment.mode === PaymentMode.CASH && payment.collectedBy) {
      const balance = await cashBalance(
        {
          tenantId: payment.tenantId,
          branchId: payment.branchId,
          staffId: payment.collectedBy,
        },
        session,
      );
      const inHandAfter = balance.cashInHandPaise - payment.amountPaise;
      if (inHandAfter < 0 && balance.handedOverPaise > 0) {
        const handoverExists = await CashHandover.exists({
          tenantId: payment.tenantId,
          staffId: payment.collectedBy,
          ...(payment.branchId ? { branchId: payment.branchId } : {}),
          status: {
            $in: [CashHandoverStatus.ACCEPTED, CashHandoverStatus.DISCREPANCY],
          },
          submittedAt: { $gte: payment.paidAt },
        }).session(session);
        if (handoverExists) {
          cashAdjustmentId = createId("cad");
          await CashAdjustment.create(
            [
              {
                _id: cashAdjustmentId,
                tenantId: payment.tenantId,
                branchId: payment.branchId,
                staffId: payment.collectedBy,
                direction: CashAdjustmentDirection.CREDIT,
                amountPaise: payment.amountPaise,
                reason: `REVERSAL_AFTER_HANDOVER_ACCEPTED payment:${payment._id}`,
                createdBy: req.auth.id,
              },
            ],
            { session },
          );
        }
      }
    }
    const auditEventId = await writeAudit({
      req,
      action: "PAYMENT_REVERSED",
      entityType: AuditEntityType.PAYMENT,
      entityId: payment._id,
      after: payment.toObject(),
      metadata: cashAdjustmentId ? { cashAdjustmentId } : undefined,
      session,
    });
    return {
      id: payment._id,
      status: payment.status,
      auditEventId,
      cashAdjustmentId,
    };
  });
}
const PAYMENT_LINK_MAX_EXPIRES_MINUTES = 30;

export async function reservePaymentLinkInSession(
  session,
  req,
  {
    token = randomToken(32),
    expiresAt = new Date(
      Date.now() +
        Math.min(
          PAYMENT_LINK_MAX_EXPIRES_MINUTES,
          Number(req.body.expiresInMinutes ?? PAYMENT_LINK_MAX_EXPIRES_MINUTES),
        ) *
          60_000,
    ),
  } = {},
) {
  if (
    req.body.expiresInMinutes != null &&
    Number(req.body.expiresInMinutes) > PAYMENT_LINK_MAX_EXPIRES_MINUTES
  ) {
    throw errors.validation([
      {
        field: "expiresInMinutes",
        message: `expiresInMinutes cannot exceed ${PAYMENT_LINK_MAX_EXPIRES_MINUTES}.`,
      },
    ]);
  }
  const tenant = await Tenant.findById(req.auth.tenantId)
    .select("featureFlags subscription")
    .session(session)
    .lean();
  assertPlatformCapability(tenant, "onlinePayments");
  const scheme = await Scheme.findOne({
    _id: req.body.schemeId,
    ...req.scope,
  }).session(session);
  if (!scheme) throw errors.notFound("Scheme");
  const quote = await payableRange(req, scheme.toObject());
  let targetCycle = quote.targetCycle;
  let intent;
  let positionVersion =
    quote.positionVersion ?? quote.expectedPositionVersion ?? scheme.version;
  if (scheme.paymentPattern === "FLEXIBLE") {
    assertExpectedPositionVersion(scheme, quote, req.body);
    await supersedeOpenCustomerFlexibleCheckouts({ req, scheme, targetCycle, session });
    await assertMaxPaymentsPerCycle({ scheme, targetCycle, session });
    const reservedPaise = await sumPendingFlexibleIntentReservationPaise(
      scheme.tenantId,
      scheme._id,
      targetCycle,
      session,
    );
    const available = await payableQuoteForOnlineCheckout(quote, scheme.tenantId, {
      schemeId: scheme._id,
      reservedPaise,
      session,
    });
    checkNewPaymentAmount(available, req.body.amountPaise);
    scheme.positionVersion += 1;
    scheme.version += 1;
    positionVersion = scheme.positionVersion;
    await scheme.save({ session });
    intent = (
      await PaymentIntent.create(
        [
          {
            _id: createId("paymentIntent"),
            tenantId: scheme.tenantId,
            branchId: scheme.branchId,
            schemeId: scheme._id,
            customerId: scheme.customerId,
            targetCycle,
            amountPaise: req.body.amountPaise,
            positionVersion,
            reservationExpiresAt: expiresAt,
          },
        ],
        { session },
      )
    )[0];
  } else if (scheme.paymentPattern === "FIXED") {
    const { reserveFixedPaymentIntentInSession } =
      await import("../lib/fixed-payment-reservation.js");
    const reserved = await reserveFixedPaymentIntentInSession(session, {
      tenantId: scheme.tenantId,
      scheme,
      amountPaise: req.body.amountPaise,
      expiresAt,
    });
    intent = reserved.intent;
    positionVersion = reserved.positionVersion;
    targetCycle = `inst:${intent.fixedFromInstallment}-${intent.fixedThroughInstallment}`;
  } else {
    const available = await applyPhonePeCheckoutLimitToQuote(quote, scheme.tenantId);
    checkAmount(available, req.body.amountPaise);
  }
  const link = (
    await PaymentLink.create(
      [
        {
          _id: createId("paymentLink"),
          tenantId: scheme.tenantId,
          branchId: scheme.branchId,
          schemeId: scheme._id,
          customerId: scheme.customerId,
          tokenHash: sha256(token),
          amountPaise: req.body.amountPaise,
          targetCycle,
          paymentIntentId: intent?._id,
          positionVersion,
          expiresAt,
          createdBy: req.auth.id,
        },
      ],
      { session },
    )
  )[0];
  return {
    id: link._id,
    token,
    url: `/pay/${token}`,
    status: link.status,
    expiresAt: link.expiresAt,
    paymentIntentId: intent?._id,
    positionVersion,
  };
}

export async function createPaymentLink(req) {
  return withTransaction((session) =>
    reservePaymentLinkInSession(session, req),
  );
}

function resolveStaffQrOrigin(req) {
  const candidates = [];
  if (req.body?.redirectUrl) {
    try {
      candidates.push(new URL(req.body.redirectUrl).origin);
    } catch {
      /* validated later */
    }
  }
  if (req.headers?.origin) candidates.push(String(req.headers.origin));
  if (req.headers?.referer) {
    try {
      candidates.push(new URL(String(req.headers.referer)).origin);
    } catch {
      /* ignore */
    }
  }
  for (const origin of candidates) {
    if (env.corsOrigins.includes(origin)) return origin;
  }
  return env.corsOrigins[0] ?? null;
}

/**
 * Agent / staff “Show QR”: reserve a payment link, start hosted PhonePe checkout,
 * return a scannable gateway URL. Customer pays on their phone; agent polls status.
 */
export async function createStaffPaymentQrSession(req) {
  const link = await createPaymentLink(req);
  const origin = resolveStaffQrOrigin(req);
  const redirectUrl =
    req.body.redirectUrl ?? (origin ? `${origin}/pay/${link.token}` : null);
  if (!redirectUrl) {
    throw errors.validation([
      {
        field: "redirectUrl",
        message:
          "redirectUrl is required when the request origin is not allowlisted.",
      },
    ]);
  }
  const initiated = await initiatePublicPayment({
    ...req,
    params: { ...(req.params ?? {}), linkToken: link.token },
    body: { ...(req.body ?? {}), redirectUrl },
    headers: {
      ...(req.headers ?? {}),
      "x-checkout-channel": "hosted",
      "X-Checkout-Channel": "hosted",
    },
  });
  const gatewayUrl =
    initiated.checkoutRedirectUrl ??
    initiated.redirectUrl ??
    initiated.paymentUrl ??
    initiated.gatewayUrl ??
    null;
  const payPageUrl = origin ? `${origin}/pay/${link.token}` : link.url;
  const qrPayload = gatewayUrl || payPageUrl;
  if (!qrPayload) {
    throw errors.dependency(
      "Payment provider did not return a checkout URL for QR display.",
    );
  }
  if (initiated.paymentId && req.auth?.id) {
    await Payment.updateOne(
      {
        _id: initiated.paymentId,
        $or: [{ collectedBy: null }, { collectedBy: { $exists: false } }],
      },
      { $set: { collectedBy: req.auth.id, source: PaymentSource.STAFF_APP } },
    );
  }
  return {
    id: link.id,
    token: link.token,
    url: link.url,
    status: link.status,
    expiresAt: link.expiresAt,
    paymentIntentId: link.paymentIntentId ?? null,
    positionVersion: link.positionVersion,
    amountPaise: req.body.amountPaise,
    paymentId: initiated.paymentId ?? null,
    gatewayUrl,
    qrPayload,
    providerOrderId: initiated.providerOrderId ?? null,
  };
}

export async function getStaffPaymentQrStatus(req) {
  const token = req.params.linkToken ?? req.params.token;
  if (!token) throw errors.notFound("Payment link");
  const link = await PaymentLink.findOne({
    tokenHash: sha256(token),
    tenantId: req.auth.tenantId,
  })
    .select("_id")
    .lean();
  if (!link) throw errors.notFound("Payment link");
  if (req.scope?.branchId) {
    const scoped = await PaymentLink.findOne({
      _id: link._id,
      ...req.scope,
    })
      .select("_id")
      .lean();
    if (!scoped) throw errors.notFound("Payment link");
  }
  const { publicPayStatus } = await import("./customer-app.service.js");
  const payload = await publicPayStatus(token);
  return payload.poll ?? payload;
}

export async function reservePaymentIntentInSession(session, req) {
  const tenant = await Tenant.findById(req.auth.tenantId)
    .select("featureFlags subscription")
    .session(session)
    .lean();
  assertPlatformCapability(tenant, "onlinePayments");
  const scheme = await Scheme.findOne({
    _id: req.params?.schemeId ?? req.body.schemeId,
    tenantId: req.auth.tenantId,
    ...(req.auth.type === "CUSTOMER" ? { customerId: req.auth.id } : {}),
    ...req.scope,
  }).session(session);
  if (!scheme) throw errors.notFound("Scheme");
  if (scheme.paymentPattern !== "FLEXIBLE") {
    throw errors.business(
      "PAYMENT_INTENT_NOT_APPLICABLE",
      "Payment intents apply only to flexible schemes.",
    );
  }
  const quote = await payableRange(req, scheme.toObject());
  const targetCycle = quote.targetCycle;
  assertExpectedPositionVersion(scheme, quote, req.body);
  await supersedeOpenCustomerFlexibleCheckouts({ req, scheme, targetCycle, session });
  await assertMaxPaymentsPerCycle({ scheme, targetCycle, session });
  const reservedPaise = await sumPendingFlexibleIntentReservationPaise(
    scheme.tenantId,
    scheme._id,
    targetCycle,
    session,
  );
  const availableQuote = await payableQuoteForOnlineCheckout(quote, scheme.tenantId, {
    schemeId: scheme._id,
    reservedPaise,
    session,
  });
  checkNewPaymentAmount(availableQuote, req.body.amountPaise);
  scheme.positionVersion += 1;
  scheme.version += 1;
  await scheme.save({ session });
  const intent = (
    await PaymentIntent.create(
      [
        {
          _id: createId("paymentIntent"),
          tenantId: scheme.tenantId,
          branchId: scheme.branchId,
          schemeId: scheme._id,
          customerId: scheme.customerId,
          targetCycle,
          amountPaise: req.body.amountPaise,
          positionVersion: scheme.positionVersion,
          reservationExpiresAt: new Date(Date.now() + 30 * 60_000),
        },
      ],
      { session },
    )
  )[0];
  const pending = (
    await Payment.create(
      [
        {
          _id: createId("payment"),
          tenantId: scheme.tenantId,
          branchId: scheme.branchId,
          schemeId: scheme._id,
          customerId: scheme.customerId,
          receiptNumber: `PENDING-${intent._id}`,
          gatewayMerchantOrderId: gatewayMerchantOrderIdForInitiation(
            intent._id,
          ),
          amountPaise: intent.amountPaise,
          targetCycle,
          mode: PaymentMode.ONLINE_GATEWAY,
          status: PaymentStatus.PENDING,
          source: PaymentSource.CUSTOMER_APP,
          paidAt: new Date(),
        },
      ],
      { session },
    )
  )[0];
  intent.paymentId = pending._id;
  await intent.save({ session });
  return {
    intent: intent.toObject(),
    paymentId: pending._id,
    tenantId: scheme.tenantId,
  };
}

export async function initiateProviderForReservedIntent(req, reserved) {
  const tenant = await Tenant.findById(reserved.tenantId)
    .select("operations branding")
    .lean();
  assertCustomerPaymentsEnabled(tenant);
  assertRedirectUrlAllowed(req.body.redirectUrl, tenant);
  const credentials = await gatewayCredentialsForPendingPayment(reserved.tenantId, reserved.paymentId);
  const existingPayment = reserved.paymentId
    ? await Payment.findById(reserved.paymentId).select("status providerTransactionId providerPayload").lean()
    : null;
  const existingCheckout = reopenablePhonePeCheckout(existingPayment);
  if (existingCheckout && shouldReopenPhonePeCheckout(req, existingPayment)) {
    const environment = credentials.environment ?? null;
    return {
      ...reserved.intent,
      paymentId: reserved.paymentId,
      providerOrderId: existingCheckout.providerOrderId,
      redirectUrl: existingCheckout.hostedUrl,
      token: existingCheckout.token,
      gatewayUrl: existingCheckout.hostedUrl
        ?? (existingCheckout.token ? phonePeSdkWebGatewayUrl(existingCheckout.token, environment) : null),
      phonePeEnvironment: environment,
    };
  }
  const provider = await initiatePhonePeCustomerCheckout({
    merchantOrderId: reserved.intent._id,
    amountPaise: reserved.intent.amountPaise,
    redirectUrl: req.body.redirectUrl,
    credentials,
    tenantId: reserved.tenantId,
    clientPlatform: readClientPlatform(req.headers),
    checkoutChannel: readCheckoutChannel(req.headers),
  });
  const paymentRow = await Payment.findById(reserved.paymentId)
    .select("gatewayMerchantOrderId")
    .lean();
  await Promise.all([
    PaymentIntent.updateOne(
      { _id: reserved.intent._id, status: PaymentIntentStatus.PENDING },
      { $set: { providerOrderId: provider.providerOrderId } },
    ),
    Payment.updateOne(
      { _id: reserved.paymentId, status: PaymentStatus.PENDING },
      {
        $set: {
          providerTransactionId: provider.providerOrderId,
          ...gatewayMerchantOrderIdWritePatch(paymentRow, reserved.intent._id),
        },
      },
    ),
  ]);
  if (
    provider.providerOrderId ||
    provider.token ||
    provider.checkoutRedirectUrl
  ) {
    await Payment.updateOne(
      { _id: reserved.paymentId, status: PaymentStatus.PENDING },
      {
        $set: {
          providerPayload: mergePhonePeProviderInitPayload(undefined, {
            checkoutChannel: provider.phonePeCheckoutChannel,
            provider,
          }),
        },
      },
    );
  }
  return {
    ...reserved.intent,
    paymentId: reserved.paymentId,
    providerOrderId: provider.providerOrderId,
    redirectUrl: provider.checkoutRedirectUrl ?? provider.redirectUrl ?? null,
    token: provider.token ?? null,
    gatewayUrl: provider.gatewayUrl ?? null,
    phonePeEnvironment: credentials.environment ?? null,
  };
}
export async function getPublicLink(token, markOpened = true) {
  const link = await PaymentLink.findOne({ tokenHash: sha256(token) });
  if (!link || link.expiresAt < new Date())
    throw new AppError(
      "PAYMENT_LINK_EXPIRED",
      "This payment link has expired.",
      410,
    );
  if (markOpened && link.status === LinkStatus.CREATED) {
    link.status = LinkStatus.OPENED;
    link.openedAt = new Date();
    await link.save();
  }
  return link;
}
async function renewFlexibleLinkReservation(link) {
  return withTransaction(async (session) => {
    const scheme = await Scheme.findById(link.schemeId).session(session);
    if (!scheme) throw errors.notFound("Scheme");
    if (link.paymentIntentId) {
      const superseded = await PaymentIntent.findOneAndUpdate(
        {
          _id: link.paymentIntentId,
          tenantId: link.tenantId,
          status: PaymentIntentStatus.PENDING,
        },
        { $set: { status: PaymentIntentStatus.FAILED }, $inc: { version: 1 } },
        { session },
      );
      if (superseded?.paymentId) {
        await Payment.updateOne(
          {
            _id: superseded.paymentId,
            tenantId: link.tenantId,
            status: PaymentStatus.PENDING,
          },
          {
            $set: {
              status: PaymentStatus.FAILED,
              providerPayload: { supersededByLinkRenew: true },
            },
          },
          { session },
        );
      }
    }
    const fakeReq = {
      auth: { tenantId: link.tenantId },
      query: { targetCycle: link.targetCycle },
      body: { targetCycle: link.targetCycle },
    };
    const quote = await payableRange(fakeReq, scheme.toObject());
    const reservedPaise = await sumPendingFlexibleIntentReservationPaise(
      link.tenantId,
      link.schemeId,
      link.targetCycle,
      session,
    );
    const adjusted = await payableQuoteForOnlineCheckout(quote, link.tenantId, {
      schemeId: link.schemeId,
      reservedPaise,
      session,
    });
    checkNewPaymentAmount(adjusted, link.amountPaise);
    scheme.positionVersion += 1;
    scheme.version += 1;
    await scheme.save({ session });
    const intent = (
      await PaymentIntent.create(
        [
          {
            _id: createId("paymentIntent"),
            tenantId: link.tenantId,
            branchId: link.branchId,
            schemeId: link.schemeId,
            customerId: link.customerId,
            targetCycle: link.targetCycle,
            amountPaise: link.amountPaise,
            positionVersion: scheme.positionVersion,
            reservationExpiresAt: link.expiresAt,
          },
        ],
        { session },
      )
    )[0];
    link.paymentIntentId = intent._id;
    link.positionVersion = scheme.positionVersion;
    link.paymentId = null;
    await link.save({ session });
    return link;
  });
}
function isPaymentLinkClaim(paymentId) {
  return paymentId && String(paymentId).startsWith("CLAIMING-");
}

export function assertRedirectUrlAllowed(redirectUrl, tenant) {
  const allowedOrigins = new Set(env.corsOrigins);
  const brandingUrl = tenant?.branding?.websiteUrl;
  if (brandingUrl) {
    try {
      allowedOrigins.add(new URL(brandingUrl).origin);
    } catch {
      /* ignore invalid branding url */
    }
  }
  let origin;
  try {
    origin = new URL(redirectUrl).origin;
  } catch {
    throw errors.validation([
      {
        field: "redirectUrl",
        message: "redirectUrl must be a valid absolute URL.",
      },
    ]);
  }
  if (!allowedOrigins.has(origin)) {
    throw errors.validation([
      {
        field: "redirectUrl",
        message: "redirectUrl origin is not allowed for this jeweller.",
      },
    ]);
  }
}

export async function initiatePublicPayment(req) {
  let link = await getPublicLink(req.params.linkToken, false);
  const tenant = await Tenant.findById(link.tenantId)
    .select("operations branding")
    .lean();
  assertCustomerPaymentsEnabled(tenant);
  assertRedirectUrlAllowed(req.body.redirectUrl, tenant);
  if (link.paymentId && !isPaymentLinkClaim(link.paymentId)) {
    const existing = await Payment.findById(link.paymentId).lean();
    if (
      [
        PaymentStatus.PENDING,
        PaymentStatus.SUCCESS,
        PaymentStatus.UNALLOCATED_PENDING_REVIEW,
      ].includes(existing?.status)
    ) {
      const staffCollectorId = link.createdBy || req.auth?.id || null;
      if (staffCollectorId && existing && !existing.collectedBy) {
        await Payment.updateOne(
          {
            _id: existing._id,
            $or: [{ collectedBy: null }, { collectedBy: { $exists: false } }],
          },
          {
            $set: {
              collectedBy: staffCollectorId,
              source: PaymentSource.STAFF_APP,
            },
          },
        );
      }
      return {
        paymentLinkId: link._id,
        paymentId: existing?._id,
        status: existing?.status,
      };
    }
    if (link.paymentIntentId) link = await renewFlexibleLinkReservation(link);
  }
  const claimMarker = `CLAIMING-${createId("payment")}`;
  const claimExpiresAt = new Date(Date.now() + 5 * 60_000);
  const claimed = await PaymentLink.findOneAndUpdate(
    {
      _id: link._id,
      $and: [
        { $or: [{ paymentId: null }, { paymentId: { $exists: false } }] },
        {
          $or: [
            { initiationClaimToken: null },
            { initiationClaimToken: { $exists: false } },
            { initiationClaimExpiresAt: { $lte: new Date() } },
          ],
        },
      ],
    },
    {
      $set: {
        initiationClaimToken: claimMarker,
        initiationClaimExpiresAt: claimExpiresAt,
      },
    },
    { new: true },
  );
  if (!claimed) {
    const current = await PaymentLink.findById(link._id).lean();
    if (current?.paymentId && !isPaymentLinkClaim(current.paymentId)) {
      const existing = await Payment.findById(current.paymentId).lean();
      return {
        paymentLinkId: current._id,
        paymentId: existing?._id,
        status: existing?.status,
      };
    }
    throw errors.business(
      "PAYMENT_LINK_BUSY",
      "Another payment attempt is already in progress for this link.",
    );
  }
  link = claimed;
  try {
    const { accountKey: gatewayAccountKey, credentials } = await gatewayAccountForLink(link);
    const provider = await initiatePhonePeCustomerCheckout({
      merchantOrderId: link._id,
      amountPaise: link.amountPaise,
      redirectUrl: req.body.redirectUrl,
      credentials,
      tenantId: link.tenantId,
      clientPlatform: readClientPlatform(req.headers),
      checkoutChannel: readCheckoutChannel(req.headers),
    });
    const staffCollectorId = link.createdBy || req.auth?.id || null;
    const pending = await Payment.create({
      _id: createId("payment"),
      tenantId: link.tenantId,
      branchId: link.branchId,
      schemeId: link.schemeId,
      customerId: link.customerId,
      receiptNumber: `PENDING-${link._id}`,
      gatewayMerchantOrderId: gatewayMerchantOrderIdForInitiation(link._id),
      gatewayAccountKey,
      amountPaise: link.amountPaise,
      targetCycle: link.targetCycle,
      mode: PaymentMode.ONLINE_GATEWAY,
      status: PaymentStatus.PENDING,
      source: staffCollectorId
        ? PaymentSource.STAFF_APP
        : PaymentSource.CUSTOMER_APP,
      ...(staffCollectorId ? { collectedBy: staffCollectorId } : {}),
      providerTransactionId: provider.providerOrderId,
      providerPayload: mergePhonePeProviderInitPayload(undefined, {
        checkoutChannel: provider.phonePeCheckoutChannel,
        provider,
      }),
      paidAt: new Date(),
    });
    const committed = await PaymentLink.updateOne(
      { _id: link._id, initiationClaimToken: claimMarker },
      {
        $set: { paymentId: pending._id },
        $unset: { initiationClaimToken: "", initiationClaimExpiresAt: "" },
      },
    );
    if (committed.modifiedCount !== 1) {
      await Payment.deleteOne({
        _id: pending._id,
        status: PaymentStatus.PENDING,
      });
      throw errors.business(
        "PAYMENT_LINK_CLAIM_LOST",
        "The payment-link claim expired before initiation completed.",
      );
    }
    if (link.paymentIntentId) {
      await PaymentIntent.updateOne(
        { _id: link.paymentIntentId, status: PaymentIntentStatus.PENDING },
        {
          $set: {
            paymentId: pending._id,
            providerOrderId: provider.providerOrderId,
          },
        },
      );
    }
    return {
      paymentLinkId: link._id,
      paymentIntentId: link.paymentIntentId,
      paymentId: pending._id,
      phonePeEnvironment: credentials?.environment ?? null,
      ...provider,
    };
  } catch (error) {
    await PaymentLink.updateOne(
      { _id: link._id, initiationClaimToken: claimMarker },
      { $unset: { initiationClaimToken: "", initiationClaimExpiresAt: "" } },
    );
    if (error instanceof AppError) throw error;
    throw errors.dependency(
      error?.message?.includes("transient")
        ? "Payment provider is temporarily unavailable. Retry shortly."
        : "Payment provider initiation failed.",
    );
  }
}
const OPEN_CHECKOUT_RECHECK_MS = 20_000;

function gatewayCheckoutCheckedRecently(payment) {
  const at = payment?.gatewayLastReconcileAt ? new Date(payment.gatewayLastReconcileAt).getTime() : 0;
  if (!at || Date.now() - at > OPEN_CHECKOUT_RECHECK_MS) return false;
  const outcome = payment.gatewayLastReconcileOutcome;
  return outcome === "STILL_PENDING" || outcome === "TRANSIENT_ERROR" || outcome === "LEASE_BUSY";
}

/** Ask PhonePe about open scheme checkouts before the customer sees the scheme or starts another payment. */
export async function settleOpenSchemeGatewayCheckouts(tenantId, schemeId) {
  if (!tenantId || !schemeId) return;
  const payments = await Payment.find({
    tenantId,
    schemeId,
    status: PaymentStatus.PENDING,
    mode: PaymentMode.ONLINE_GATEWAY,
  }).lean();
  for (const payment of payments) {
    if (gatewayCheckoutCheckedRecently(payment)) continue;
    const reopenable = reopenablePhonePeCheckout(payment);
    if (!payment.providerTransactionId && !reopenable) {
      const intent = await PaymentIntent.findOne({
        tenantId,
        paymentId: payment._id,
        status: PaymentIntentStatus.PENDING,
      }).lean();
      if (intent) {
        await rollbackFailedPaymentIntentReservation(
          { intent, paymentId: payment._id },
          new Error("Checkout never started"),
        );
      }
      continue;
    }
    try {
      const { reconcileGatewayPayment } = await import("./phonepe-reconcile.service.js");
      const result = await reconcileGatewayPayment(payment, {
        source: "CUSTOMER_PAY_START",
        leaseWorkerLabel: "customer-scheme",
      });
      if (result?.outcome === "LEASE_BUSY") {
        await reconcileGatewayPayment(payment, { source: "CUSTOMER_PAY_START" });
      }
    } catch (error) {
      logger.warn(
        { err: error, paymentId: payment._id, schemeId },
        "Open scheme checkout could not be reconciled",
      );
    }
  }
}

/** A stored SDK token only opens inside the PhonePe SDK, so a hosted (browser) caller needs a fresh checkout. */
export function sdkCheckoutUnusableForRequest(req, payment) {
  return readCheckoutChannel(req.headers) === "hosted"
    && reopenablePhonePeCheckout(payment)?.channel === PhonePePersistedCheckoutChannel.SDK_ORDER;
}

/** Reopened mercury / hosted sandbox links often show a generic error after a few minutes. */
export const PHONEPE_HOSTED_REOPEN_MAX_MS = 2 * 60_000;

function phonePeHostedCheckoutAgeMs(payment) {
  const raw = payment?.providerPayload?.phonePeInitiatedAt;
  if (!raw) return Number.POSITIVE_INFINITY;
  const t = new Date(raw).getTime();
  return Number.isFinite(t) ? Date.now() - t : Number.POSITIVE_INFINITY;
}

/** When false, initiateProviderForReservedIntent calls PhonePe again instead of reusing a stored URL/token. */
export function shouldReopenPhonePeCheckout(req, payment) {
  const existingCheckout = reopenablePhonePeCheckout(payment);
  if (!existingCheckout) return false;
  if (sdkCheckoutUnusableForRequest(req, payment)) return false;
  const customerHosted =
    req.auth?.type === "CUSTOMER"
    && readCheckoutChannel(req.headers) === "hosted"
    && existingCheckout.channel === PhonePePersistedCheckoutChannel.HOSTED_REDIRECT;
  if (customerHosted && phonePeHostedCheckoutAgeMs(payment) > PHONEPE_HOSTED_REOPEN_MAX_MS) {
    return false;
  }
  return true;
}

async function reuseLiveSchemeCheckout(req) {
  const schemeId = req.params?.schemeId ?? req.body?.schemeId;
  const tenantId = req.auth?.tenantId;
  await settleOpenSchemeGatewayCheckouts(tenantId, schemeId);
  const intents = await PaymentIntent.find({
    tenantId,
    schemeId,
    status: PaymentIntentStatus.PENDING,
    reservationExpiresAt: { $gt: new Date() },
  }).lean();
  if (!intents.length) return null;
  const requested = Number(req.body?.amountPaise);
  // A different amount starts its own checkout; cycle capacity already counts the open one.
  const match = intents.find((row) => row.amountPaise === requested);
  if (!match) return null;
  const payment = match.paymentId
    ? await Payment.findOne({
      _id: match.paymentId,
      tenantId,
      status: PaymentStatus.PENDING,
    }).lean()
    : null;
  if (!payment || sdkCheckoutUnusableForRequest(req, payment)) return null;
  // PhonePe accepts each merchant order id once. After the reopen window, leave this
  // reservation so the caller can expire it and start a checkout with a new id.
  if (payment.providerTransactionId && !shouldReopenPhonePeCheckout(req, payment)) return null;
  return initiateProviderForReservedIntent(req, {
    intent: match,
    paymentId: payment._id,
    tenantId,
  });
}

export async function createPaymentIntent(req) {
  const reused = await reuseLiveSchemeCheckout(req);
  if (reused) return reused;
  let reserved;
  await withTransaction(async (session) => {
    reserved = await reservePaymentIntentInSession(session, req);
  });
  try {
    return await initiateProviderForReservedIntent(req, reserved);
  } catch (error) {
    await rollbackFailedPaymentIntentReservation(reserved, error);
    throw error;
  }
}

export async function createSdkPaymentIntent(req) {
  const reused = await reuseLiveSchemeCheckout(req);
  if (reused) return reused;
  let reserved;
  await withTransaction(async (session) => {
    const scheme = await Scheme.findOne({
      _id: req.params.schemeId,
      tenantId: req.auth.tenantId,
      customerId: req.auth.id,
    }).session(session);
    if (!scheme) throw errors.notFound("Scheme");
    if (scheme.paymentPattern !== "FLEXIBLE")
      throw errors.business(
        "PAYMENT_INTENT_NOT_APPLICABLE",
        "SDK payment orders apply only to flexible schemes.",
      );
    const quote = await payableRange(req, scheme.toObject());
    const targetCycle = quote.targetCycle;
    assertExpectedPositionVersion(scheme, quote, req.body);
    await supersedeOpenCustomerFlexibleCheckouts({ req, scheme, targetCycle, session });
    await assertMaxPaymentsPerCycle({ scheme, targetCycle, session });
    const reservedPaise = await sumPendingFlexibleIntentReservationPaise(
      scheme.tenantId,
      scheme._id,
      targetCycle,
      session,
    );
    const availableQuote = await payableQuoteForOnlineCheckout(quote, scheme.tenantId, {
      schemeId: scheme._id,
      reservedPaise,
      session,
    });
    checkNewPaymentAmount(availableQuote, req.body.amountPaise);
    scheme.positionVersion += 1;
    scheme.version += 1;
    await scheme.save({ session });
    const intent = (
      await PaymentIntent.create(
        [
          {
            _id: createId("paymentIntent"),
            tenantId: scheme.tenantId,
            branchId: scheme.branchId,
            schemeId: scheme._id,
            customerId: scheme.customerId,
            targetCycle,
            amountPaise: req.body.amountPaise,
            positionVersion: scheme.positionVersion,
            reservationExpiresAt: new Date(Date.now() + 30 * 60_000),
          },
        ],
        { session },
      )
    )[0];
    const pending = (
      await Payment.create(
        [
          {
            _id: createId("payment"),
            tenantId: scheme.tenantId,
            branchId: scheme.branchId,
            schemeId: scheme._id,
            customerId: scheme.customerId,
            receiptNumber: `PENDING-${intent._id}`,
            gatewayMerchantOrderId: gatewayMerchantOrderIdForInitiation(
              intent._id,
            ),
            amountPaise: intent.amountPaise,
            targetCycle,
            mode: PaymentMode.ONLINE_GATEWAY,
            status: PaymentStatus.PENDING,
            source: PaymentSource.CUSTOMER_APP,
            paidAt: new Date(),
          },
        ],
        { session },
      )
    )[0];
    intent.paymentId = pending._id;
    await intent.save({ session });
    reserved = {
      intent: intent.toObject(),
      paymentId: pending._id,
      tenantId: scheme.tenantId,
    };
  });
  try {
    const tenant = await Tenant.findById(reserved.tenantId)
      .select("operations branding")
      .lean();
    assertCustomerPaymentsEnabled(tenant);
    assertRedirectUrlAllowed(req.body.redirectUrl, tenant);
    const credentials = await gatewayCredentialsForPendingPayment(reserved.tenantId, reserved.paymentId);
    const provider = await initiatePhonePeCustomerCheckout({
      merchantOrderId: reserved.intent._id,
      amountPaise: reserved.intent.amountPaise,
      redirectUrl: req.body.redirectUrl,
      credentials,
      tenantId: reserved.tenantId,
      checkoutChannel: "sdk",
    });
    const paymentRow = await Payment.findById(reserved.paymentId)
      .select("gatewayMerchantOrderId")
      .lean();
    await Promise.all([
      PaymentIntent.updateOne(
        { _id: reserved.intent._id, status: PaymentIntentStatus.PENDING },
        { $set: { providerOrderId: provider.providerOrderId } },
      ),
      Payment.updateOne(
        { _id: reserved.paymentId, status: PaymentStatus.PENDING },
        {
          $set: {
            providerTransactionId: provider.providerOrderId,
            ...gatewayMerchantOrderIdWritePatch(
              paymentRow,
              reserved.intent._id,
            ),
          },
        },
      ),
    ]);
    return {
      ...reserved.intent,
      paymentId: reserved.paymentId,
      providerOrderId: provider.providerOrderId,
      merchantOrderId: reserved.intent._id,
      token: provider.token,
      gatewayUrl: provider.gatewayUrl ?? null,
      phonePeEnvironment: credentials?.environment ?? null,
      status: provider.status,
    };
  } catch (error) {
    await rollbackFailedPaymentIntentReservation(reserved, error);
    throw error;
  }
}

/** Fixed scheme: reserve link, create SDK order (merchantOrderId = link id), pending payment. */
export async function createFixedSdkPayment(req) {
  if (!req.body.redirectUrl) {
    throw errors.validation([
      {
        field: "redirectUrl",
        message: "redirectUrl is required for PhonePe SDK checkout.",
      },
    ]);
  }
  req.body.schemeId = req.params.schemeId;
  req.scope = { tenantId: req.auth.tenantId, customerId: req.auth.id };
  let linkMeta;
  await withTransaction(async (session) => {
    linkMeta = await reservePaymentLinkInSession(session, req);
  });
  const link = await PaymentLink.findById(linkMeta.id).lean();
  if (!link) throw errors.notFound("Payment link");
  const tenant = await Tenant.findById(link.tenantId)
    .select("operations branding")
    .lean();
  assertCustomerPaymentsEnabled(tenant);
  assertRedirectUrlAllowed(req.body.redirectUrl, tenant);
  if (link.paymentId && !isPaymentLinkClaim(link.paymentId)) {
    const existing = await Payment.findById(link.paymentId).lean();
    if (
      [
        PaymentStatus.PENDING,
        PaymentStatus.SUCCESS,
        PaymentStatus.UNALLOCATED_PENDING_REVIEW,
      ].includes(existing?.status)
    ) {
      throw errors.business(
        "PAYMENT_LINK_BUSY",
        "A payment attempt is already in progress for this scheme.",
        {
          paymentLinkId: link._id,
          paymentId: existing?._id,
          status: existing?.status,
        },
      );
    }
  }
  const claimMarker = `CLAIMING-${createId("payment")}`;
  const claimExpiresAt = new Date(Date.now() + 5 * 60_000);
  const claimed = await PaymentLink.findOneAndUpdate(
    {
      _id: link._id,
      $and: [
        { $or: [{ paymentId: null }, { paymentId: { $exists: false } }] },
        {
          $or: [
            { initiationClaimToken: null },
            { initiationClaimToken: { $exists: false } },
            { initiationClaimExpiresAt: { $lte: new Date() } },
          ],
        },
      ],
    },
    {
      $set: {
        initiationClaimToken: claimMarker,
        initiationClaimExpiresAt: claimExpiresAt,
      },
    },
    { new: true },
  );
  if (!claimed) {
    throw errors.business(
      "PAYMENT_LINK_BUSY",
      "Another payment attempt is already in progress for this link.",
    );
  }
  try {
    const { accountKey: gatewayAccountKey, credentials } = await gatewayAccountForLink(claimed);
    const provider = await initiatePhonePeCustomerCheckout({
      merchantOrderId: claimed._id,
      amountPaise: claimed.amountPaise,
      redirectUrl: req.body.redirectUrl,
      credentials,
      tenantId: claimed.tenantId,
      checkoutChannel: "sdk",
    });
    const pending = await Payment.create({
      _id: createId("payment"),
      tenantId: claimed.tenantId,
      branchId: claimed.branchId,
      schemeId: claimed.schemeId,
      customerId: claimed.customerId,
      receiptNumber: `PENDING-${claimed._id}`,
      gatewayMerchantOrderId: gatewayMerchantOrderIdForInitiation(claimed._id),
      gatewayAccountKey,
      amountPaise: claimed.amountPaise,
      targetCycle: claimed.targetCycle,
      mode: PaymentMode.ONLINE_GATEWAY,
      status: PaymentStatus.PENDING,
      source: PaymentSource.CUSTOMER_APP,
      providerTransactionId: provider.providerOrderId,
      paidAt: new Date(),
    });
    const committed = await PaymentLink.updateOne(
      { _id: claimed._id, initiationClaimToken: claimMarker },
      {
        $set: { paymentId: pending._id },
        $unset: { initiationClaimToken: "", initiationClaimExpiresAt: "" },
      },
    );
    if (committed.modifiedCount !== 1) {
      await Payment.deleteOne({
        _id: pending._id,
        status: PaymentStatus.PENDING,
      });
      throw errors.business(
        "PAYMENT_LINK_CLAIM_LOST",
        "The payment-link claim expired before initiation completed.",
      );
    }
    if (claimed.paymentIntentId) {
      await PaymentIntent.updateOne(
        { _id: claimed.paymentIntentId, status: PaymentIntentStatus.PENDING },
        {
          $set: {
            paymentId: pending._id,
            providerOrderId: provider.providerOrderId,
          },
        },
      );
    }
    return {
      paymentLinkId: claimed._id,
      linkToken: linkMeta.token,
      url: linkMeta.url,
      amountPaise: claimed.amountPaise,
      status: claimed.status,
      expiresAt: claimed.expiresAt,
      paymentId: pending._id,
      sdkToken: provider.token,
      gatewayUrl: provider.gatewayUrl ?? null,
      phonePeEnvironment: credentials?.environment ?? null,
      merchantOrderId: claimed._id,
      providerOrderId: provider.providerOrderId,
    };
  } catch (error) {
    await PaymentLink.updateOne(
      { _id: claimed._id, initiationClaimToken: claimMarker },
      { $unset: { initiationClaimToken: "", initiationClaimExpiresAt: "" } },
    );
    if (error instanceof AppError) throw error;
    throw errors.dependency(
      error?.message?.includes("transient")
        ? "Payment provider is temporarily unavailable. Retry shortly."
        : "Payment provider initiation failed.",
    );
  }
}

export async function cancelPaymentIntent(req) {
  return withTransaction(async (session) => {
    const intent = await PaymentIntent.findOne({
      _id: req.params.intentId,
      tenantId: req.auth.tenantId,
      customerId: req.auth.id,
    }).session(session);
    if (!intent) throw errors.notFound("Payment intent");
    if (intent.status !== PaymentIntentStatus.PENDING)
      throw new AppError(
        "PAYMENT_INTENT_NOT_PENDING",
        "Only a pending payment intent can be cancelled.",
        409,
      );
    const scheme = await Scheme.findById(intent.schemeId).session(session);
    const expected = readExpectedPositionVersion(req.body);
    if (expected != null && expected !== scheme.positionVersion)
      throw new AppError(
        "PAYMENT_POSITION_CHANGED",
        "The payable position changed. Request a fresh quote.",
        409,
      );
    intent.status = PaymentIntentStatus.CANCELLED;
    intent.version += 1;
    await intent.save({ session });
    await Payment.updateOne(
      { _id: intent.paymentId, status: PaymentStatus.PENDING },
      {
        $set: {
          status: PaymentStatus.FAILED,
          providerPayload: { cancellationReason: "CUSTOMER_CANCELLED" },
        },
      },
      { session },
    );
    scheme.positionVersion += 1;
    scheme.version += 1;
    await scheme.save({ session });
    return { ...intent.toObject(), positionVersion: scheme.positionVersion };
  });
}
export async function cancelPaymentLink(req) {
  return withTransaction(async (session) => {
    const link = await PaymentLink.findOne({
      _id: req.params.linkId,
      ...req.scope,
      status: { $in: [LinkStatus.CREATED, LinkStatus.SENT, LinkStatus.OPENED] },
    }).session(session);
    if (!link)
      throw errors.business(
        "PAYMENT_LINK_NOT_CANCELLABLE",
        "This payment link cannot be cancelled.",
      );
    link.status = LinkStatus.CANCELLED;
    await link.save({ session });
    if (link.paymentIntentId) {
      const intent = await PaymentIntent.findOneAndUpdate(
        { _id: link.paymentIntentId, status: PaymentIntentStatus.PENDING },
        {
          $set: { status: PaymentIntentStatus.CANCELLED },
          $inc: { version: 1 },
        },
        { new: true, session },
      );
      if (intent)
        await Scheme.updateOne(
          { _id: link.schemeId },
          { $inc: { positionVersion: 1, version: 1 } },
          { session },
        );
    }
    if (link.paymentId)
      await Payment.updateOne(
        { _id: link.paymentId, status: PaymentStatus.PENDING },
        {
          $set: {
            status: PaymentStatus.FAILED,
            providerPayload: { cancellationReason: "LINK_CANCELLED" },
          },
        },
        { session },
      );
    return link.toObject();
  });
}

/** @deprecated use persistVerifiedWebhook from webhook-event.service.js */
export async function persistWebhook(args) {
  const { persistVerifiedWebhook } = await import("./webhook-event.service.js");
  return persistVerifiedWebhook({
    tenantId: args.tenantId,
    provider: args.provider,
    providerEventId: args.providerEventId,
    signatureHeader: args.signature,
    rawBody: args.rawBody,
    payload: args.payload,
  });
}
