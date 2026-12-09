import { createId } from "../lib/ids.js";
import { gatewayCredentialsForStoreAttempt, storeGatewayBranchId } from "../lib/phonepe-gateway-account.js";
import { errors, AppError } from "../lib/app-error.js";
import { withTransaction } from "../lib/transaction.js";
import { assertEcommerceOperational } from "../lib/ecommerce-access.js";
import { tenantForEcommerceCheckout } from "../lib/ecommerce-checkout-tenant.js";
import {
  assertCustomerPaymentAllowed,
  deriveEcommerceCheckoutCapability,
} from "../lib/ecommerce-checkout-capability.js";
import { findActivePaymentAttempt } from "../lib/ecommerce-payment-in-flight.js";
import { orderUsesCod } from "../lib/ecommerce-cod.js";
import { assertLinkedSchemeBacking } from "./ecommerce-scheme-reservation.service.js";
import { assertOrderPaymentBoundary } from "../lib/ecommerce-order-payment-boundary.js";
import { EcommercePaymentAttemptOperationalStatus } from "../constants/enums.js";
import { hashIdempotencyBody } from "./idempotency.service.js";
import {
  initiatePhonePeCustomerCheckout,
  readCheckoutChannel,
} from "../lib/phonepe-customer-checkout-init.js";
import {
  mapPhonePeCustomerCheckoutResponse,
  mergePhonePeProviderInitPayload,
  PhonePePersistedCheckoutChannel,
  readPersistedPhonePeCheckoutRedirectUrl,
} from "../lib/phonepe-customer-web-checkout.js";
import {
  EcommerceFulfilmentSettings,
  EcommerceOrder,
  EcommerceOrderEvent,
  EcommercePaymentAttempt,
  EcommerceTaxSettings,
} from "../models/index.js";
import {
  EcommerceOrderEventType,
  EcommerceOrderStatus,
  EcommercePaymentAttemptStatus,
} from "../constants/enums.js";

export function mapPaymentIntent(row, order) {
  const orderId = row.orderId ?? order?.id ?? order?._id;
  return {
    id: row._id,
    orderId,
    status: row.status,
    amountPaise: row.amountPaise,
    currency: row.currency ?? "INR",
    providerOrderId: row.providerOrderId ?? null,
    merchantOrderId: row.merchantOrderId ?? row._id,
    redirectUrl: row.redirectUrl ?? null,
    ...mapPhonePeCustomerCheckoutResponse(row),
    orderStatus: order?.status ?? null,
    paymentAllowed: true,
    paymentCompleted: order?.status === EcommerceOrderStatus.PAID,
    statusPollUrl: orderId ? `/app/shop/orders/${orderId}/payment-intents/${row._id}` : null,
    failureReason: row.failureReason ?? null,
    operationalStatus: row.operationalStatus ?? null,
    createdAt: row.createdAt ?? null,
    idempotencyKey: row.idempotencyKey ?? null,
  };
}

export function mapCustomerActivePaymentAttempt(row, { includeToken = true } = {}) {
  if (!row) return null;
  return {
    id: row._id,
    status: row.status,
    amountPaise: row.amountPaise,
    currency: row.currency ?? "INR",
    merchantOrderId: row.merchantOrderId ?? row._id,
    token: includeToken ? (row.sdkToken ?? null) : null,
    redirectUrl: row.redirectUrl ?? null,
    failureReason: row.failureReason ?? null,
    operationalStatus: row.operationalStatus ?? null,
    idempotencyKey: row.idempotencyKey ?? null,
  };
}

export async function loadPaymentCapability(tenantId, tenantLite) {
  const tenant = await tenantForEcommerceCheckout(tenantId, tenantLite);
  const fulfilmentRow = await EcommerceFulfilmentSettings.findOne({ tenantId }).lean();
  const taxSettings = await EcommerceTaxSettings.findOne({ tenantId }).lean();
  return deriveEcommerceCheckoutCapability({
    taxSettings,
    fulfilmentSettingsRow: fulfilmentRow ?? {},
    tenant,
  });
}

async function initiateProviderForAttempt(
  attempt,
  order,
  redirectUrl,
  tenantId,
  created,
  clientPlatform,
  checkoutChannel,
) {
  if (["FAILED", "SUCCEEDED"].includes(attempt.status)) {
    throw errors.business(
      "PAYMENT_ATTEMPT_TERMINAL",
      "This payment session has ended. Retry to start a new checkout.",
      { paymentAttemptId: attempt._id, status: attempt.status },
    );
  }
  const persistedCheckoutUrl = readPersistedPhonePeCheckoutRedirectUrl(attempt);
  if (
    attempt.status === EcommercePaymentAttemptStatus.INITIATED
    && attempt.providerOrderId
    && order.status === EcommerceOrderStatus.PENDING_PAYMENT
    && (persistedCheckoutUrl || attempt.sdkToken)
  ) {
    return { paymentIntent: mapPaymentIntent(attempt, order), created: false };
  }

  const claimMarker = `CLAIM-${createId("claim")}`;
  const claimExpiresAt = new Date(Date.now() + 5 * 60_000);
  const claimed = await EcommercePaymentAttempt.findOneAndUpdate(
    {
      _id: attempt._id,
      tenantId,
      status: { $in: [EcommercePaymentAttemptStatus.PENDING, EcommercePaymentAttemptStatus.INITIATED] },
      providerOrderId: { $in: [null, ""] },
      $or: [
        { initiationClaimToken: null },
        { initiationClaimToken: { $exists: false } },
        { initiationClaimExpiresAt: { $lte: new Date() } },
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
    let fresh = await EcommercePaymentAttempt.findById(attempt._id).lean();
    for (let i = 0; i < 25; i += 1) {
      if (
        fresh?.providerOrderId
        && (readPersistedPhonePeCheckoutRedirectUrl(fresh) || fresh.sdkToken)
      ) {
        return { paymentIntent: mapPaymentIntent(fresh, order), created: false };
      }
      const claimActive =
        fresh?.initiationClaimToken
        && fresh.initiationClaimExpiresAt
        && new Date(fresh.initiationClaimExpiresAt) > new Date();
      if (!claimActive) break;
      await new Promise((resolve) => {
        setTimeout(resolve, 40);
      });
      fresh = await EcommercePaymentAttempt.findById(attempt._id).lean();
    }
    if (
      fresh?.providerOrderId
      && (readPersistedPhonePeCheckoutRedirectUrl(fresh) || fresh.sdkToken)
    ) {
      return { paymentIntent: mapPaymentIntent(fresh, order), created: false };
    }
    if (
      fresh?.initiationClaimToken
      && fresh.initiationClaimExpiresAt
      && new Date(fresh.initiationClaimExpiresAt) > new Date()
    ) {
      throw errors.business(
        "PAYMENT_INITIATION_IN_PROGRESS",
        "Payment initiation is already in progress for this attempt.",
        { paymentAttemptId: attempt._id },
      );
    }
    throw errors.business(
      "PAYMENT_INITIATION_UNAVAILABLE",
      "Payment attempt cannot be initiated in its current state.",
      { paymentAttemptId: attempt._id, status: fresh?.status },
    );
  }

  const tenant = await tenantForEcommerceCheckout(tenantId);
  const credentials = await gatewayCredentialsForStoreAttempt(tenant, claimed, storeGatewayBranchId(order));
  try {
    const provider = await initiatePhonePeCustomerCheckout({
      merchantOrderId: claimed.merchantOrderId ?? claimed._id,
      amountPaise: claimed.amountPaise,
      redirectUrl: claimed.redirectUrl ?? redirectUrl,
      credentials,
      tenantId,
      clientPlatform,
      checkoutChannel,
    });
    await EcommercePaymentAttempt.updateOne(
      {
        _id: claimed._id,
        initiationClaimToken: claimMarker,
        status: {
          $in: [EcommercePaymentAttemptStatus.PENDING, EcommercePaymentAttemptStatus.INITIATED],
        },
      },
      {
        $set: {
          status: EcommercePaymentAttemptStatus.INITIATED,
          providerOrderId: provider.providerOrderId,
          merchantOrderId: provider.merchantOrderId ?? claimed.merchantOrderId ?? claimed._id,
          sdkToken:
            provider.phonePeCheckoutChannel === PhonePePersistedCheckoutChannel.SDK_ORDER
              ? provider.token ?? null
              : null,
          providerPayload: mergePhonePeProviderInitPayload(claimed.providerPayload, {
            checkoutChannel: provider.phonePeCheckoutChannel,
            provider,
          }),
          providerInitConfirmedAt: new Date(),
          operationalStatus: EcommercePaymentAttemptOperationalStatus.AWAITING_PROVIDER,
          gatewayReconcileNextAt: new Date(Date.now() + 60_000),
        },
        $unset: { initiationClaimToken: "", initiationClaimExpiresAt: "" },
        $inc: { version: 1 },
      },
    );
    const fresh = await EcommercePaymentAttempt.findById(claimed._id).lean();
    return {
      paymentIntent: mapPaymentIntent(
        fresh ?? {
          ...(typeof claimed.toObject === "function" ? claimed.toObject() : claimed),
          ...provider,
          status: EcommercePaymentAttemptStatus.INITIATED,
        },
        order,
      ),
      created,
    };
  } catch (error) {
    await EcommercePaymentAttempt.updateOne(
      { _id: claimed._id, initiationClaimToken: claimMarker },
      {
        $set: {
          operationalStatus: EcommercePaymentAttemptOperationalStatus.INITIATION_UNCERTAIN,
          initiationUncertainAt: new Date(),
          failureReason: "PROVIDER_INITIATION_UNCERTAIN",
          gatewayReconcileNextAt: new Date(),
        },
        $unset: { initiationClaimToken: "", initiationClaimExpiresAt: "" },
        $inc: { version: 1 },
      },
    );
    if (error instanceof AppError) throw error;
    throw errors.business(
      "PAYMENT_INITIATION_UNCERTAIN",
      "Payment may have started at the provider. Poll status or wait for reconciliation.",
      { paymentAttemptId: claimed._id },
    );
  }
}

function paymentAttemptInProgress(attempt) {
  return errors.business("PAYMENT_ATTEMPT_IN_PROGRESS", "Resume the existing payment session.", {
    paymentAttemptId: attempt._id,
  });
}

export async function createEcommercePaymentIntent(req) {
  assertEcommerceOperational(req.tenant);
  const capability = await loadPaymentCapability(req.auth.tenantId, req.tenant);
  assertCustomerPaymentAllowed(capability);

  const idempotencyKey = String(req.headers["x-idempotency-key"] ?? "").trim();
  if (!idempotencyKey) {
    throw errors.validation([{ field: "x-idempotency-key", message: "Idempotency key is required." }]);
  }
  const bodyHash = hashIdempotencyBody(req.body);
  const redirectUrl = String(req.body.redirectUrl ?? "").trim();
  if (!redirectUrl) {
    throw errors.validation([{ field: "redirectUrl", message: "redirectUrl is required." }]);
  }

  const orderId = req.params.orderId;
  let reserved;
  try {
    reserved = await withTransaction(async (session) => {
      const existingByKey = await EcommercePaymentAttempt.findOne({
        tenantId: req.auth.tenantId,
        idempotencyKey,
      }).session(session);
      if (existingByKey) {
        if (existingByKey.orderId !== orderId || existingByKey.customerId !== req.auth.id) {
          throw errors.conflict(
            "IDEMPOTENCY_KEY_REUSED",
            "This idempotency key was already used with a different request.",
          );
        }
        if (existingByKey.creationBodyHash && existingByKey.creationBodyHash !== bodyHash) {
          throw errors.conflict(
            "IDEMPOTENCY_KEY_REUSED",
            "This idempotency key was already used with a different request.",
          );
        }
        const order = await EcommerceOrder.findOne({
          _id: existingByKey.orderId,
          tenantId: req.auth.tenantId,
          customerId: req.auth.id,
        }).session(session);
        if (!order) throw errors.notFound("Order");
        if (["FAILED", "SUCCEEDED"].includes(existingByKey.status)) {
          throw errors.business(
            "PAYMENT_ATTEMPT_TERMINAL",
            "This idempotency key belongs to a finished payment attempt. Retry with a new session.",
            { paymentAttemptId: existingByKey._id, status: existingByKey.status },
          );
        }
        return { kind: "REPLAY", attempt: existingByKey.toObject(), order: order.toObject() };
      }

      const order = await EcommerceOrder.findOne({
        _id: orderId,
        tenantId: req.auth.tenantId,
        customerId: req.auth.id,
      }).session(session);
      if (!order) throw errors.notFound("Order");
      if (orderUsesCod(order.toObject())) {
        throw errors.business("ORDER_NOT_PAYABLE", "Cash on delivery orders cannot be paid online.", {
          paymentMethod: order.paymentMethod,
        });
      }
      if (order.status === EcommerceOrderStatus.PAID) {
        throw errors.business("ORDER_ALREADY_PAID", "Order is already paid.");
      }
      if (order.status !== EcommerceOrderStatus.PENDING_PAYMENT) {
        throw errors.business("ORDER_NOT_PAYABLE", "Order is not awaiting payment.", {
          status: order.status,
        });
      }
      const boundary = await assertOrderPaymentBoundary({
        orderRow: order.toObject(),
        tenant: req.tenant,
        customerId: req.auth.id,
        session,
      });
      if (!boundary.ok) {
        throw new AppError(
          boundary.code ?? "ORDER_NOT_PAYABLE",
          "Order cannot be paid in its current state.",
          422,
          boundary,
        );
      }

      const active = await findActivePaymentAttempt(req.auth.tenantId, order._id, session);
      if (active && active.idempotencyKey !== idempotencyKey) {
        throw paymentAttemptInProgress(active);
      }
      if (active?.idempotencyKey === idempotencyKey) {
        return { kind: "REPLAY", attempt: active, order: order.toObject() };
      }

      const attemptId = createId("epay");
      const attempt = (
        await EcommercePaymentAttempt.create(
          [
            {
              _id: attemptId,
              tenantId: req.auth.tenantId,
              orderId: order._id,
              customerId: req.auth.id,
              status: EcommercePaymentAttemptStatus.PENDING,
              amountPaise: order.totalPaise,
              currency: "INR",
              provider: "PHONEPE",
              merchantOrderId: attemptId,
              idempotencyKey,
              creationBodyHash: bodyHash,
              redirectUrl,
              expiresAt: order.expiresAt,
            },
          ],
          { session },
        )
      )[0];

      await EcommerceOrderEvent.create(
        [
          {
            _id: createId("eoev"),
            tenantId: req.auth.tenantId,
            orderId: order._id,
            type: EcommerceOrderEventType.PAYMENT_INITIATED,
            actorType: "CUSTOMER",
            actorId: req.auth.id,
            payload: { paymentAttemptId: attempt._id },
          },
        ],
        { session },
      );

      return {
        kind: "NEW",
        attempt: attempt.toObject(),
        order: order.toObject(),
      };
    });
  } catch (err) {
    if (err?.code === 11000) {
      const row = await EcommercePaymentAttempt.findOne({
        tenantId: req.auth.tenantId,
        idempotencyKey,
      }).lean();
      if (row) {
        if (row.orderId !== orderId || row.customerId !== req.auth.id) {
          throw errors.conflict(
            "IDEMPOTENCY_KEY_REUSED",
            "This idempotency key was already used with a different request.",
          );
        }
        if (row.creationBodyHash && row.creationBodyHash !== bodyHash) {
          throw errors.conflict(
            "IDEMPOTENCY_KEY_REUSED",
            "This idempotency key was already used with a different request.",
          );
        }
        const order = await EcommerceOrder.findOne({
          _id: row.orderId,
          tenantId: req.auth.tenantId,
          customerId: req.auth.id,
        }).lean();
        if (order) {
          reserved = { kind: "REPLAY", attempt: row, order };
        }
      } else {
        const active = await findActivePaymentAttempt(req.auth.tenantId, orderId);
        if (active?.customerId === req.auth.id) throw paymentAttemptInProgress(active);
        throw err;
      }
    } else throw err;
  }

  // A retry must not initiate a provider charge after cancellation or expiry,
  // even when it finds an earlier PENDING attempt by idempotency key.
  const payable = await EcommerceOrder.exists({
    _id: reserved.order._id,
    tenantId: req.auth.tenantId,
    customerId: req.auth.id,
    status: EcommerceOrderStatus.PENDING_PAYMENT,
    expiresAt: { $gt: new Date() },
  });
  if (!payable) {
    throw errors.business("ORDER_NOT_PAYABLE", "Order is no longer awaiting payment.");
  }

  if (reserved.kind === "REPLAY" && reserved.order.financialSnapshot?.schemePurchase) {
    await withTransaction((session) => assertLinkedSchemeBacking(reserved.order, session));
  }

  const clientPlatform = String(req.headers["x-platform"] ?? req.headers["X-Platform"] ?? "").trim();
  const checkoutChannel = readCheckoutChannel(req.headers);
  return initiateProviderForAttempt(
    reserved.attempt,
    reserved.order,
    redirectUrl,
    req.auth.tenantId,
    reserved.kind === "NEW",
    clientPlatform,
    checkoutChannel,
  );
}

export async function getEcommercePaymentIntent(req) {
  assertEcommerceOperational(req.tenant);
  let row = await EcommercePaymentAttempt.findOne({
    _id: req.params.paymentAttemptId,
    tenantId: req.auth.tenantId,
    customerId: req.auth.id,
  }).lean();
  if (!row) throw errors.notFound("Payment attempt");
  const { maybeReconcileLiveEcommercePaymentAttempt } = await import(
    "./ecommerce-payment-reconcile.service.js"
  );
  await maybeReconcileLiveEcommercePaymentAttempt(row, { at: new Date() });
  row = (await EcommercePaymentAttempt.findById(row._id).lean()) ?? row;
  const order = await EcommerceOrder.findOne({
    _id: row.orderId,
    tenantId: req.auth.tenantId,
    customerId: req.auth.id,
  }).lean();
  if (order?.financialSnapshot?.schemePurchase && order.status === EcommerceOrderStatus.PENDING_PAYMENT) {
    await withTransaction((session) => assertLinkedSchemeBacking(order, session));
  }
  return mapPaymentIntent(row, order);
}

export async function listAdminOrderPaymentAttempts(req) {
  const { loadEcommerceOrderForAdmin } = await import("../lib/ecommerce-admin-order-scope.js");
  const order = await loadEcommerceOrderForAdmin(req, req.params.orderId, { lean: true });
  const items = await EcommercePaymentAttempt.find({
    tenantId: req.auth.tenantId,
    orderId: order._id,
  })
    .sort({ createdAt: -1 })
    .lean();
  return { items };
}

export async function listAdminOrderPaymentAttemptEvents(req) {
  const { loadEcommerceOrderForAdmin } = await import("../lib/ecommerce-admin-order-scope.js");
  const order = await loadEcommerceOrderForAdmin(req, req.params.orderId, { lean: true });
  const { EcommercePaymentAttemptEvent } = await import("../models/index.js");
  const attemptId = req.query.paymentAttemptId;
  const filter = { tenantId: req.auth.tenantId, orderId: order._id };
  if (attemptId) filter.paymentAttemptId = String(attemptId);
  const items = await EcommercePaymentAttemptEvent.find(filter).sort({ at: -1 }).limit(200).lean();
  return { items };
}
