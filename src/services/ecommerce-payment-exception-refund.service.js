import { storedGatewayCredentialsOrNull } from "../lib/phonepe-gateway-account.js";
import { reserveCapacityForRefundRetry } from "../lib/ecommerce-refund-allocator.js";
import { getBookingPaymentHandlers } from "../lib/ecommerce-booking-payment-handlers.js";
import { claimManualRefund } from "../lib/ecommerce-manual-refund.js";
import { selectOrderRefund } from "../lib/order-refund-selection.js";
import { createId } from "../lib/ids.js";
import { errors, AppError } from "../lib/app-error.js";
import { withTransaction } from "../lib/transaction.js";
import {
  AlertType,
  EcommerceOrderEventType,
  EcommerceOrderPaymentExceptionStatus,
  EcommerceOrderRefundSource,
  EcommerceOrderStatus,
  EcommercePaymentExceptionRefundStatus,
} from "../constants/enums.js";
import {
  EcommerceOrder,
  EcommerceOrderEvent,
  EcommercePaymentAttempt,
  EcommercePaymentAttemptEvent,
  EcommercePaymentExceptionRefund,
  Tenant,
} from "../models/index.js";
import {
  callbackTypeKey,
  phonePeProvider,
  } from "../integrations/phonepe.provider.js";
import {
  ECOMMERCE_OUTBOX_TOPICS,
  enqueueEcommerceOutboxEvent,
} from "../lib/ecommerce-commerce-outbox.js";
import { upsertOperationalAlert } from "../lib/operational-alert.js";
import {
  isEcommercePaymentExceptionRefundMerchantId,
  isEcommercePaymentMerchantOrderId,
} from "../lib/ecommerce-payment-reference.js";

function refundCallbackKind(type) {
  const key = callbackTypeKey(type);
  if (key === "PG_REFUND_COMPLETED") return "COMPLETED";
  if (key === "PG_REFUND_FAILED") return "FAILED";
  if (key === "PG_REFUND_ACCEPTED") return "ACCEPTED";
  return "UNKNOWN";
}

function parseRefundAmountPaise(payload) {
  const amount = Number(payload.amount ?? payload.refundAmount ?? 0);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return amount;
}

function refundCurrencyValid(payload) {
  const currency = payload.currency ?? payload.currencyCode ?? payload.currency_code;
  if (!currency) return true;
  const normalized = String(currency).toUpperCase();
  return normalized === "INR" || normalized === "IN";
}

const TERMINAL_REFUND_STATUSES = new Set([
  EcommercePaymentExceptionRefundStatus.SUCCEEDED,
  EcommercePaymentExceptionRefundStatus.MANUAL_RECORDED,
]);

async function clearResolvedPaymentException(tenantId, orderId, session) {
  const outstanding = await EcommercePaymentExceptionRefund.exists({ tenantId, orderId,
    refundSource: EcommerceOrderRefundSource.PAYMENT_EXCEPTION,
    status: { $nin: [...TERMINAL_REFUND_STATUSES] } }).session(session);
  if (!outstanding) await EcommerceOrder.updateOne({ _id: orderId, tenantId,
    paymentExceptionStatus: { $in: [EcommerceOrderPaymentExceptionStatus.DUPLICATE_PAYMENT_REFUND_REQUIRED,
      EcommerceOrderPaymentExceptionStatus.LATE_SUCCESS_REFUND_REQUIRED] } },
  { $set: { paymentExceptionStatus: null }, $inc: { version: 1 } }, { session });
}

async function resolveExceptionRefundCase({ tenantId, payload }) {
  const providerRefundId = payload.refundId ?? payload.merchantRefundId ?? null;
  const originalMerchantOrderId =
    payload.originalMerchantOrderId ?? payload.merchantOrderId ?? null;

  if (providerRefundId) {
    const byProvider = await EcommercePaymentExceptionRefund.findOne({
      tenantId,
      providerRefundId: String(providerRefundId),
    }).lean();
    if (byProvider) return byProvider;
  }
  if (providerRefundId && isEcommercePaymentExceptionRefundMerchantId(providerRefundId)) {
    const byId = await EcommercePaymentExceptionRefund.findOne({
      _id: providerRefundId,
      tenantId,
    }).lean();
    if (byId) return byId;
  }
  if (originalMerchantOrderId && isEcommercePaymentMerchantOrderId(originalMerchantOrderId)) {
    const matches = await EcommercePaymentExceptionRefund.find({
      tenantId,
      merchantOrderId: originalMerchantOrderId,
    }).limit(2).lean();
    return matches.length === 1 ? matches[0] : null;
  }
  return null;
}

async function assertRefundPaymentReference(refundCase, payload) {
  const originalMerchantOrderId =
    payload.originalMerchantOrderId ?? payload.merchantOrderId ?? null;
  const attempt = await EcommercePaymentAttempt.findOne({
    _id: refundCase.paymentAttemptId,
    tenantId: refundCase.tenantId,
  }).lean();
  if (!attempt) return { ok: false, code: "ATTEMPT_MISSING" };
  const expectedMerchant = attempt.merchantOrderId ?? attempt._id;
  if (
    originalMerchantOrderId
    && originalMerchantOrderId !== expectedMerchant
    && originalMerchantOrderId !== attempt._id
  ) {
    return { ok: false, code: "ORIGINAL_PAYMENT_MISMATCH" };
  }
  if (
    refundCase.merchantOrderId
    && originalMerchantOrderId
    && refundCase.merchantOrderId !== originalMerchantOrderId
  ) {
    return { ok: false, code: "CASE_MERCHANT_MISMATCH" };
  }
  return { ok: true, attempt };
}
export async function getAdminPaymentExceptionRefund(req) {
  const { loadEcommerceOrderForAdmin } = await import("../lib/ecommerce-admin-order-scope.js");
  const order = await loadEcommerceOrderForAdmin(req, req.params.orderId, { lean: true });
  const selected = await selectOrderRefund(EcommercePaymentExceptionRefund, req, order._id);
  return { orderId: order._id, ...selected };

}

const REFUND_APPLICABLE_EXCEPTIONS = new Set([
  EcommerceOrderPaymentExceptionStatus.LATE_SUCCESS_REFUND_REQUIRED,
  EcommerceOrderPaymentExceptionStatus.DUPLICATE_PAYMENT_REFUND_REQUIRED,
]);

/**
 * Sends a claimed (INITIATED) refund to the provider and records the outcome. Shared by the staff
 * path and the system path for order-less booking refunds. A provider error whose outcome is
 * unknown leaves the row PROVIDER_PENDING, never FAILED, so its capacity stays held.
 */
async function callProviderForRefund({ tenantId, refundRow, claimed }) {
  const merchantRefundId = refundRow._id;
  const tenant = await Tenant.findById(tenantId).select("+integrationSecrets").lean();
  // Refund through the merchant that captured the payment (a branch account or the main one).
  const capture = refundRow.paymentAttemptId
    ? await EcommercePaymentAttempt.findOne({ _id: refundRow.paymentAttemptId, tenantId }).select("gatewayAccountKey").lean()
    : null;
  const credentials = await storedGatewayCredentialsOrNull(tenant, capture, "EcommercePaymentAttempt");
  try {
    const provider = await phonePeProvider.initiateRefund({
      merchantRefundId,
      originalMerchantOrderId: claimed.refund.merchantOrderId,
      amountPaise: claimed.refund.amountPaise,
      credentials,
      tenantId,
    });
    const updated = await EcommercePaymentExceptionRefund.findOneAndUpdate(
      {
        _id: refundRow._id,
        tenantId,
        status: EcommercePaymentExceptionRefundStatus.INITIATED,
      },
      {
        $set: {
          status: EcommercePaymentExceptionRefundStatus.PROVIDER_PENDING,
          providerRefundId: provider.refundId ?? merchantRefundId,
          providerPayload: provider,
        },
        $inc: { version: 1 },
      },
      { new: true },
    );
    if (!updated) {
      const current = await EcommercePaymentExceptionRefund.findById(refundRow._id).lean();
      return { refund: current ?? claimed.refund, initiated: false, inFlight: true };
    }
    return { refund: updated.toObject(), initiated: true };
  } catch (error) {
    await EcommercePaymentExceptionRefund.updateOne(
      {
        _id: refundRow._id,
        tenantId,
        status: EcommercePaymentExceptionRefundStatus.INITIATED,
      },
      {
        $set: {
          status: EcommercePaymentExceptionRefundStatus.PROVIDER_PENDING,
          failureReason: "PROVIDER_INITIATION_UNCERTAIN",
        },
        $inc: { version: 1 },
      },
    );
    if (error instanceof AppError) throw error;
    throw errors.business(
      "REFUND_INITIATION_UNCERTAIN",
      "Refund may have started at the provider. Reconcile or retry with the same merchant refund id.",
      { refundId: refundRow._id, merchantRefundId },
    );
  }
}

export async function initiateAdminPaymentExceptionRefund(req) {
  const { loadEcommerceOrderForAdmin } = await import("../lib/ecommerce-admin-order-scope.js");
  const order = await loadEcommerceOrderForAdmin(req, req.params.orderId, { lean: true });
  const { refund: refundRow } = await selectOrderRefund(EcommercePaymentExceptionRefund, req, order._id, { mutation: true });
  if (!refundRow) throw errors.notFound("Payment exception refund");
  const workflowRefund =
    refundRow.refundSource === EcommerceOrderRefundSource.ORDER_CANCELLATION
    || refundRow.refundSource === EcommerceOrderRefundSource.ORDER_RETURN;
  if (
    !workflowRefund
    && !REFUND_APPLICABLE_EXCEPTIONS.has(order.paymentExceptionStatus)
  ) {
    throw errors.business("REFUND_NOT_APPLICABLE", "Order has no payment exception refund case.");
  }
  if (
    !workflowRefund
    && order.status === EcommerceOrderStatus.PAID
    && order.paymentExceptionStatus
      !== EcommerceOrderPaymentExceptionStatus.DUPLICATE_PAYMENT_REFUND_REQUIRED
  ) {
    throw errors.business("REFUND_NOT_APPLICABLE", "Paid orders use standard refund flows.");
  }
  if (TERMINAL_REFUND_STATUSES.has(refundRow.status)) {
    return { refund: refundRow, initiated: false };
  }
  if (
    refundRow.status === EcommercePaymentExceptionRefundStatus.PROVIDER_PENDING
    || refundRow.status === EcommercePaymentExceptionRefundStatus.INITIATED
  ) {
    return { refund: refundRow, initiated: false, inFlight: true };
  }

  const merchantRefundId = refundRow._id;
  let claimed;
  try {
    claimed = await withTransaction(async (session) => {
      const before = await EcommercePaymentExceptionRefund.findOne({
        _id: refundRow._id,
        tenantId: req.auth.tenantId,
      }).session(session).lean();
      // Retrying a failed refund reuses the row and takes its capacity again atomically.
      if (before?.status === EcommercePaymentExceptionRefundStatus.FAILED) {
        await reserveCapacityForRefundRetry({ tenantId: req.auth.tenantId, refundRow: before, session });
      }
      const updated = await EcommercePaymentExceptionRefund.findOneAndUpdate(
        {
          _id: refundRow._id,
          tenantId: req.auth.tenantId,
          status: {
            $in: [
              EcommercePaymentExceptionRefundStatus.ASSIGNED,
              EcommercePaymentExceptionRefundStatus.FAILED,
            ],
          },
        },
        {
          $set: {
            status: EcommercePaymentExceptionRefundStatus.INITIATED,
            assignedUserId: req.auth.id,
            providerRefundId: merchantRefundId,
          },
          $inc: { version: 1 },
        },
        { session, new: true },
      );
      if (!updated) {
        const current = await EcommercePaymentExceptionRefund.findOne({
          _id: refundRow._id,
          tenantId: req.auth.tenantId,
        })
          .session(session)
          .lean();
        if (current && TERMINAL_REFUND_STATUSES.has(current.status)) {
          return { kind: "DONE", refund: current };
        }
        if (
          current?.status === EcommercePaymentExceptionRefundStatus.PROVIDER_PENDING
          || current?.status === EcommercePaymentExceptionRefundStatus.INITIATED
        ) {
          return { kind: "IN_FLIGHT", refund: current };
        }
        throw errors.conflict("REFUND_STATE_RACE", "Refund case changed elsewhere.");
      }
      await EcommerceOrderEvent.create(
        [
          {
            _id: createId("eoev"),
            tenantId: req.auth.tenantId,
            orderId: order._id,
            type: EcommerceOrderEventType.REFUND_INITIATED,
            actorType: "STAFF",
            actorId: req.auth.id,
            payload: { refundId: updated._id, merchantRefundId },
          },
        ],
        { session },
      );
      return { kind: "CALL_PROVIDER", refund: updated.toObject() };
    });
  } catch (err) {
    if (err?.code === 11000) {
      const current = await EcommercePaymentExceptionRefund.findById(refundRow._id).lean();
      if (current) return { refund: current, initiated: false, inFlight: true };
    }
    throw err;
  }

  if (claimed.kind === "DONE") {
    return { refund: claimed.refund, initiated: false };
  }
  if (claimed.kind === "IN_FLIGHT") {
    return { refund: claimed.refund, initiated: false, inFlight: true };
  }

  return callProviderForRefund({ tenantId: req.auth.tenantId, refundRow, claimed });
}

export async function recordAdminPaymentExceptionRefundManual(req) {
  const reference = String(req.body.providerRefundReference ?? "").trim();
  const reason = String(req.body.reason ?? "").trim();
  const evidenceNote = String(req.body.evidenceNote ?? "").trim();
  if (!reference) {
    throw errors.validation([
      { field: "providerRefundReference", message: "Provider refund reference is required." },
    ]);
  }
  if (!reason || reason.length < 8) {
    throw errors.validation([
      { field: "reason", message: "A reason of at least 8 characters is required for manual recording." },
    ]);
  }
  if (!evidenceNote || evidenceNote.length < 8) {
    throw errors.validation([
      { field: "evidenceNote", message: "Evidence note of at least 8 characters is required." },
    ]);
  }
  const order = await EcommerceOrder.findOne({
    _id: req.params.orderId,
    tenantId: req.auth.tenantId,
  }).lean();
  if (!order) throw errors.notFound("Order");

  return withTransaction(async (session) => {
    const { refund: selected } = await selectOrderRefund(EcommercePaymentExceptionRefund, req, order._id, { mutation: true, session });
    if (!selected) throw errors.notFound("Refund case");
    const updated = await claimManualRefund(session, { tenantId: req.auth.tenantId, orderId: order._id, refundId: selected._id, reference, userId: req.auth.id });
    await EcommerceOrderEvent.create(
      [
        {
          _id: createId("eoev"),
          tenantId: req.auth.tenantId,
          orderId: order._id,
          type: EcommerceOrderEventType.REFUND_CONFIRMED,
          actorType: "STAFF",
          actorId: req.auth.id,
          payload: {
            refundId: updated._id,
            manual: true,
            reference,
            reason,
            evidenceNote,
          },
        },
      ],
      { session },
    );
    await enqueueEcommerceOutboxEvent({
      tenantId: req.auth.tenantId,
      topic: ECOMMERCE_OUTBOX_TOPICS.REFUND_COMPLETED,
      key: `${order._id}:${updated._id}:manual`,
      payload: { orderId: order._id, refundId: updated._id, manual: true },
      session,
    });
    await clearResolvedPaymentException(req.auth.tenantId, order._id, session);
    if (updated.refundSource === EcommerceOrderRefundSource.ORDER_CANCELLATION) {
      const { completeOnlineCancellationAfterRefund } = await import(
        "./ecommerce-order-cancellation.service.js"
      );
      await completeOnlineCancellationAfterRefund({
        tenantId: req.auth.tenantId,
        orderId: order._id,
        refundId: updated._id,
        session,
      });
    }
    return { refund: updated.toObject() };
  });
}

async function recordBookingRefundEvent({ refund, outcome, reason, session }) {
  await EcommercePaymentAttemptEvent.create([{
    _id: createId("epayev"),
    tenantId: refund.tenantId,
    bookingId: refund.bookingId,
    purpose: refund.purpose,
    paymentAttemptId: refund.paymentAttemptId,
    direction: "INBOUND",
    outcome,
    reason: reason ?? "",
    payload: { refundId: refund._id, providerRefundId: refund.providerRefundId },
  }], { session });
}

export async function confirmPaymentExceptionRefundFromProvider({
  tenantId,
  orderId,
  refundCaseId,
  providerRefundId,
  amountPaise,
  currency,
  providerPayload,
  session,
}) {
  // Refunds of a booking capture that has no order yet are owned by the booking: orderId is empty.
  const ownerFilter = orderId ? { orderId } : { orderId: { $in: [null, ""] }, bookingId: { $type: "string" } };
  const existing = await EcommercePaymentExceptionRefund.findOne({
    tenantId,
    ...ownerFilter,
    _id: refundCaseId,
  })
    .session(session)
    .lean();
  if (!existing) return { outcome: "NOT_FOUND" };
  if (TERMINAL_REFUND_STATUSES.has(existing.status)) {
    return { outcome: "ALREADY_CLOSED", refund: existing };
  }
  if (existing.status === EcommercePaymentExceptionRefundStatus.MANUAL_RECORDED) {
    return { outcome: "ALREADY_CLOSED", refund: existing };
  }
  if (existing.providerRefundId && providerRefundId && existing.providerRefundId !== providerRefundId) {
    return { outcome: "REFUND_ID_MISMATCH" };
  }
  if (Number(amountPaise) !== Number(existing.amountPaise)) {
    return { outcome: "AMOUNT_MISMATCH" };
  }
  const caseCurrency = String(existing.currency ?? "INR").toUpperCase();
  const payloadCurrency = String(currency ?? caseCurrency).toUpperCase();
  if (caseCurrency !== payloadCurrency) {
    return { outcome: "CURRENCY_MISMATCH" };
  }

  const updated = await EcommercePaymentExceptionRefund.findOneAndUpdate(
    {
      _id: refundCaseId,
      tenantId,
      ...ownerFilter,
      status: {
        $in: [
          EcommercePaymentExceptionRefundStatus.PROVIDER_PENDING,
          EcommercePaymentExceptionRefundStatus.INITIATED,
          EcommercePaymentExceptionRefundStatus.ASSIGNED,
        ],
      },
    },
    {
      $set: {
        status: EcommercePaymentExceptionRefundStatus.SUCCEEDED,
        providerRefundId: providerRefundId ?? existing.providerRefundId,
        providerPayload,
      },
      $inc: { version: 1 },
    },
    { session, new: true },
  );
  if (!updated) {
    const replay = await EcommercePaymentExceptionRefund.findOne({
      _id: refundCaseId,
      tenantId,
      status: EcommercePaymentExceptionRefundStatus.SUCCEEDED,
    })
      .session(session)
      .lean();
    if (replay) return { outcome: "ALREADY_CLOSED", refund: replay };
    return { outcome: "STATE_RACE" };
  }
  if (!orderId) {
    await recordBookingRefundEvent({ refund: updated, outcome: "REFUND_CONFIRMED", reason: "PROVIDER", session });
    await getBookingPaymentHandlers().onRefundSettled({ refund: updated.toObject(), session });
    return { outcome: "SUCCEEDED", refund: updated.toObject() };
  }
  await EcommerceOrderEvent.create(
    [
      {
        _id: createId("eoev"),
        tenantId,
        orderId,
        type: EcommerceOrderEventType.REFUND_CONFIRMED,
        actorType: "SYSTEM",
        payload: { refundId: updated._id, providerRefundId: updated.providerRefundId },
      },
    ],
    { session },
  );
  await enqueueEcommerceOutboxEvent({
    tenantId,
    topic: ECOMMERCE_OUTBOX_TOPICS.REFUND_COMPLETED,
    key: `${orderId}:${updated._id}`,
    payload: { orderId, refundId: updated._id },
    session,
  });
  await clearResolvedPaymentException(tenantId, orderId, session);
  // A refund of a booking capture that was opened against the converted order (the excess advance)
  // still belongs to the booking: let it clear refundStatus.
  if (updated.bookingId) {
    await getBookingPaymentHandlers().onRefundSettled({ refund: updated.toObject(), session });
  }
  if (updated.refundSource === EcommerceOrderRefundSource.ORDER_CANCELLATION) {
    const { completeOnlineCancellationAfterRefund } = await import(
      "./ecommerce-order-cancellation.service.js"
    );
    await completeOnlineCancellationAfterRefund({
      tenantId,
      orderId,
      refundId: updated._id,
      session,
    });
  }
  return { outcome: "SUCCEEDED", refund: updated.toObject() };
}

async function recordVerifiedRefundFailure({
  tenantId,
  refundCase,
  providerRefundId,
  providerPayload,
  failureReason,
  session,
}) {
  if (TERMINAL_REFUND_STATUSES.has(refundCase.status)) {
    return { outcome: "ALREADY_CLOSED", refund: refundCase };
  }
  const updated = await EcommercePaymentExceptionRefund.findOneAndUpdate(
    {
      _id: refundCase._id,
      tenantId,
      status: {
        $nin: [
          EcommercePaymentExceptionRefundStatus.SUCCEEDED,
          EcommercePaymentExceptionRefundStatus.MANUAL_RECORDED,
        ],
      },
    },
    {
      $set: {
        status: EcommercePaymentExceptionRefundStatus.FAILED,
        providerRefundId: providerRefundId ?? refundCase.providerRefundId,
        failureReason: String(failureReason ?? "PROVIDER_REFUND_FAILED").slice(0, 500),
        providerPayload,
      },
      $inc: { version: 1 },
    },
    { session, new: true },
  );
  if (!updated) return { outcome: "STATE_RACE" };
  if (!refundCase.orderId) {
    await recordBookingRefundEvent({
      refund: updated, outcome: "REFUND_FAILED", reason: String(failureReason ?? "PROVIDER_REFUND_FAILED"), session,
    });
    await upsertOperationalAlert({
      tenantId,
      type: AlertType.PAYMENT_REVIEW,
      entityId: refundCase.bookingId ?? refundCase._id,
      title: "Booking refund failed at provider",
      message: "Provider reported refund failure. Retry initiation or record manual resolution with evidence.",
      metadata: { bookingId: refundCase.bookingId, refundCaseId: refundCase._id, providerRefundId: updated.providerRefundId },
      session,
    });
    await getBookingPaymentHandlers().onRefundFailed({ refund: updated.toObject(), session });
    return { outcome: "FAILED", refund: updated.toObject() };
  }
  await EcommerceOrderEvent.create(
    [
      {
        _id: createId("eoev"),
        tenantId,
        orderId: refundCase.orderId,
        type: EcommerceOrderEventType.REFUND_FAILED,
        actorType: "SYSTEM",
        payload: { refundId: updated._id, providerRefundId: updated.providerRefundId },
      },
    ],
    { session },
  );
  await upsertOperationalAlert({
    tenantId,
    type: AlertType.PAYMENT_REVIEW,
    entityId: refundCase.orderId ?? refundCase.bookingId,
    title: "Ecommerce exception refund failed at provider",
    message: "Provider reported refund failure. Retry initiation or record manual resolution with evidence.",
    metadata: {
      orderId: refundCase.orderId,
      refundCaseId: refundCase._id,
      providerRefundId: updated.providerRefundId,
    },
  });
  if (updated.bookingId) {
    await getBookingPaymentHandlers().onRefundFailed({ refund: updated.toObject(), session });
  }
  return { outcome: "FAILED", refund: updated.toObject() };
}

export async function processEcommercePhonePeRefundWebhook({
  tenantId,
  type,
  payload = {},
  providerEventId,
}) {
  const kind = refundCallbackKind(type);
  if (kind === "UNKNOWN") return { outcome: "IGNORED" };

  const refundCase = await resolveExceptionRefundCase({ tenantId, payload });
  if (!refundCase) {
    await upsertOperationalAlert({
      tenantId,
      type: AlertType.PAYMENT_REVIEW,
      entityId: providerEventId ?? createId("epayref"),
      title: "Unmatched ecommerce refund callback",
      message: "Refund webhook did not match a payment exception refund case.",
      metadata: { type: callbackTypeKey(type), payload },
    });
    return { outcome: "UNMATCHED" };
  }

  const referenceCheck = await assertRefundPaymentReference(refundCase, payload);
  if (!referenceCheck.ok) {
    await upsertOperationalAlert({
      tenantId,
      type: AlertType.PAYMENT_REVIEW,
      entityId: refundCase.orderId ?? refundCase.bookingId,
      title: "Ecommerce refund reference mismatch",
      message: `Refund callback failed validation (${referenceCheck.code}).`,
      metadata: { orderId: refundCase.orderId, refundCaseId: refundCase._id, payload },
    });
    return { outcome: referenceCheck.code };
  }

  const providerRefundId =
    payload.refundId ?? payload.merchantRefundId ?? refundCase.providerRefundId ?? providerEventId;

  if (kind === "ACCEPTED") {
    if (TERMINAL_REFUND_STATUSES.has(refundCase.status)) {
      return { outcome: "ALREADY_CLOSED", refundId: refundCase._id };
    }
    await EcommercePaymentExceptionRefund.updateOne(
      {
        _id: refundCase._id,
        tenantId,
        status: { $nin: [...TERMINAL_REFUND_STATUSES] },
      },
      {
        $set: {
          status: EcommercePaymentExceptionRefundStatus.PROVIDER_PENDING,
          providerRefundId,
          providerPayload: payload,
        },
      },
    );
    return { outcome: "ACCEPTED", refundId: refundCase._id };
  }

  if (kind === "FAILED") {
    return withTransaction(async (session) =>
      recordVerifiedRefundFailure({
        tenantId,
        refundCase,
        providerRefundId,
        providerPayload: payload,
        failureReason: payload.reason ?? payload.failureReason ?? "PROVIDER_REFUND_FAILED",
        session,
      }),
    );
  }

  if (kind === "COMPLETED") {
    const amountPaise = parseRefundAmountPaise(payload);
    if (!amountPaise) {
      await upsertOperationalAlert({
        tenantId,
        type: AlertType.PAYMENT_REVIEW,
        entityId: refundCase.orderId ?? refundCase.bookingId,
        title: "Invalid ecommerce refund amount",
        message: "Refund completed callback missing a valid amount.",
        metadata: { refundCaseId: refundCase._id, providerRefundId },
      });
      return { outcome: "INVALID_AMOUNT" };
    }
    if (!refundCurrencyValid(payload)) {
      return { outcome: "CURRENCY_MISMATCH" };
    }
    return withTransaction(async (session) =>
      confirmPaymentExceptionRefundFromProvider({
        tenantId,
        orderId: refundCase.orderId,
        refundCaseId: refundCase._id,
        providerRefundId,
        amountPaise,
        currency: payload.currency ?? refundCase.currency ?? "INR",
        providerPayload: payload,
        session,
      }),
    );
  }

  return { outcome: "IGNORED" };
}

export async function listAdminPaymentExceptions(req) {
  const tenantId = req.auth.tenantId;
  const limit = Math.min(Number(req.query.limit) || 50, 100);

  const [refundRows, stuckAttempts, uncertainAttempts, exceptionOrders] = await Promise.all([
    EcommercePaymentExceptionRefund.find({
      tenantId,
      status: {
        $in: [
          EcommercePaymentExceptionRefundStatus.ASSIGNED,
          EcommercePaymentExceptionRefundStatus.INITIATED,
          EcommercePaymentExceptionRefundStatus.PROVIDER_PENDING,
          EcommercePaymentExceptionRefundStatus.FAILED,
        ],
      },
    })
      .sort({ updatedAt: -1 })
      .limit(limit)
      .lean(),
    EcommercePaymentAttempt.find({
      tenantId,
      operationalStatus: "STUCK_RECONCILE",
    })
      .sort({ updatedAt: -1 })
      .limit(limit)
      .lean(),
    EcommercePaymentAttempt.find({
      tenantId,
      operationalStatus: "INITIATION_UNCERTAIN",
    })
      .sort({ updatedAt: -1 })
      .limit(limit)
      .lean(),
    EcommerceOrder.find({
      tenantId,
      paymentExceptionStatus: EcommerceOrderPaymentExceptionStatus.LATE_SUCCESS_REFUND_REQUIRED,
    })
      .sort({ updatedAt: -1 })
      .limit(limit)
      .lean(),
  ]);

  const items = [];
  for (const row of refundRows) {
    items.push({
      kind: "EXCEPTION_REFUND",
      orderId: row.orderId,
      refundCaseId: row._id,
      status: row.status,
      amountPaise: row.amountPaise,
      currency: row.currency ?? "INR",
      providerRefundId: row.providerRefundId ?? null,
      merchantOrderId: row.merchantOrderId ?? null,
      failureReason: row.failureReason ?? null,
      updatedAt: row.updatedAt ?? null,
    });
  }
  for (const row of stuckAttempts) {
    items.push({
      kind: "STUCK_RECONCILE",
      orderId: row.orderId,
      paymentAttemptId: row._id,
      status: row.status,
      operationalStatus: row.operationalStatus,
      amountPaise: row.amountPaise,
      merchantOrderId: row.merchantOrderId ?? row._id,
      providerOrderId: row.providerOrderId ?? null,
      gatewayReconcileAttempts: row.gatewayReconcileAttempts ?? 0,
      updatedAt: row.updatedAt ?? null,
    });
  }
  for (const row of uncertainAttempts) {
    items.push({
      kind: "INITIATION_UNCERTAIN",
      orderId: row.orderId,
      paymentAttemptId: row._id,
      status: row.status,
      operationalStatus: row.operationalStatus,
      amountPaise: row.amountPaise,
      merchantOrderId: row.merchantOrderId ?? row._id,
      failureReason: row.failureReason ?? null,
      updatedAt: row.updatedAt ?? null,
    });
  }
  for (const row of exceptionOrders) {
    const already = items.some((i) => i.orderId === row._id && i.kind === "EXCEPTION_REFUND");
    if (!already) {
      items.push({
        kind: "LATE_SUCCESS_REFUND_REQUIRED",
        orderId: row._id,
        orderStatus: row.status,
        paymentExceptionStatus: row.paymentExceptionStatus,
        amountPaise: row.totalPaise,
        updatedAt: row.updatedAt ?? null,
      });
    }
  }

  items.sort((a, b) => {
    const ta = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
    const tb = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
    return tb - ta;
  });

  return { items: items.slice(0, limit) };
}

/**
 * Starts the provider refund for a booking-owned refund row (no order). Same claim, capacity and
 * uncertainty rules as the staff path: only ASSIGNED or FAILED rows start, a FAILED retry takes its
 * capacity back first, and an unknown provider outcome leaves the row PROVIDER_PENDING.
 */
export async function initiateBookingCaptureRefund({ tenantId, refundId }) {
  const claimed = await withTransaction(async (session) => {
    const before = await EcommercePaymentExceptionRefund.findOne({ _id: refundId, tenantId }).session(session).lean();
    if (!before) throw errors.notFound("Booking refund");
    if (before.orderId) {
      throw errors.business("REFUND_ORDER_OWNED", "This refund belongs to an order; use the order refund flow.");
    }
    if (TERMINAL_REFUND_STATUSES.has(before.status)) return { kind: "DONE", refund: before };
    if (
      before.status === EcommercePaymentExceptionRefundStatus.PROVIDER_PENDING
      || before.status === EcommercePaymentExceptionRefundStatus.INITIATED
    ) return { kind: "IN_FLIGHT", refund: before };
    if (before.status === EcommercePaymentExceptionRefundStatus.FAILED) {
      await reserveCapacityForRefundRetry({ tenantId, refundRow: before, session });
    }
    const updated = await EcommercePaymentExceptionRefund.findOneAndUpdate(
      {
        _id: refundId,
        tenantId,
        status: { $in: [EcommercePaymentExceptionRefundStatus.ASSIGNED, EcommercePaymentExceptionRefundStatus.FAILED] },
      },
      { $set: { status: EcommercePaymentExceptionRefundStatus.INITIATED, providerRefundId: refundId }, $inc: { version: 1 } },
      { session, new: true },
    );
    if (!updated) throw errors.conflict("REFUND_STATE_RACE", "Refund case changed elsewhere.");
    await recordBookingRefundEvent({ refund: updated, outcome: "REFUND_INITIATED", reason: "SYSTEM", session });
    return { kind: "CALL_PROVIDER", refund: updated.toObject() };
  });
  if (claimed.kind === "DONE") return { refund: claimed.refund, initiated: false };
  if (claimed.kind === "IN_FLIGHT") return { refund: claimed.refund, initiated: false, inFlight: true };
  return callProviderForRefund({ tenantId, refundRow: claimed.refund, claimed });
}
