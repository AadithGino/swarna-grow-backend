import {
  AuditEntityType,
  LinkStatus,
  PaymentIntentStatus,
  PaymentStatus,
  SchemeStatus,
} from "../constants/enums.js";
import { env } from "../config/env.js";
import { OutboxEvent, Payment, PaymentIntent, PaymentLink, Scheme } from "../models/index.js";
import { withTransaction } from "./transaction.js";

export function pendingEnrolmentGraceMs() {
  return (env.PENDING_ENROLMENT_EXPIRY_HOURS ?? 168) * 3_600_000;
}

async function expirePendingEnrolmentCore({ session, tenantId, schemeId, req, graceMs = pendingEnrolmentGraceMs() }) {
  if (!schemeId) return { expired: false };
  const scheme = await Scheme.findOne({
    _id: schemeId,
    tenantId,
    status: SchemeStatus.PENDING_PAYMENT,
  }).session(session);
  if (!scheme) return { expired: false };
  const enrolledAt = new Date(scheme.createdAt ?? 0).getTime();
  if (Date.now() - enrolledAt < graceMs) return { expired: false, reason: "WITHIN_GRACE" };
  const hasAllocatedSuccess = await Payment.exists({
    tenantId,
    schemeId,
    status: PaymentStatus.SUCCESS,
    allocatedAmountPaise: { $gt: 0 },
  }).session(session);
  if (hasAllocatedSuccess) return { expired: false, reason: "ALLOCATED_SUCCESS" };
  const hasPending = await Payment.exists({
    tenantId,
    schemeId,
    status: PaymentStatus.PENDING,
  }).session(session);
  if (hasPending) return { expired: false, reason: "PENDING_PAYMENT" };
  const now = new Date();
  const hasOpenCheckoutLink = await PaymentLink.exists({
    tenantId,
    schemeId,
    status: { $nin: [LinkStatus.PAID, LinkStatus.EXPIRED, LinkStatus.CANCELLED] },
    expiresAt: { $gt: now },
  }).session(session);
  if (hasOpenCheckoutLink) {
    return { expired: false, reason: "PENDING_PAYMENT_LINK" };
  }
  const hasOpenPaymentIntent = await PaymentIntent.exists({
    tenantId,
    schemeId,
    status: PaymentIntentStatus.PENDING,
    reservationExpiresAt: { $gt: now },
  }).session(session);
  if (hasOpenPaymentIntent) {
    return { expired: false, reason: "PENDING_PAYMENT_INTENT" };
  }
  scheme.status = SchemeStatus.ENROLMENT_EXPIRED;
  scheme.version += 1;
  await scheme.save({ session });
  await OutboxEvent.create(
    [
      {
        tenantId,
        topic: "scheme.enrolment.expired",
        key: scheme._id,
        payload: {
          schemeId: scheme._id,
          customerId: scheme.customerId,
          branchId: scheme.branchId,
          planId: scheme.planId,
        },
      },
    ],
    { session },
  );
  if (req) {
    const { writeAudit } = await import("../services/audit.service.js");
    await writeAudit({
      req,
      action: "SCHEME_ENROLMENT_EXPIRED",
      entityType: AuditEntityType.SCHEME,
      entityId: scheme._id,
      after: scheme.toObject(),
      session,
    });
  }
  return { expired: true, schemeId: scheme._id };
}

export async function expirePendingEnrolmentInSession({ session, tenantId, schemeId, req, graceMs }) {
  return expirePendingEnrolmentCore({ session, tenantId, schemeId, req, graceMs });
}

export async function expirePendingEnrolmentIfUnpaid({ tenantId, schemeId, req, graceMs }) {
  if (!schemeId) return { expired: false };
  return withTransaction(async (session) =>
    expirePendingEnrolmentCore({ session, tenantId, schemeId, req, graceMs }),
  );
}

/** Closes unpaid enrolments once the grace period has passed with no open checkout. */
export async function expireStalePendingEnrolments({ now = new Date(), limit = 100, graceMs = pendingEnrolmentGraceMs() } = {}) {
  const rows = await Scheme.find({
    status: SchemeStatus.PENDING_PAYMENT,
    createdAt: { $lt: new Date(now.getTime() - graceMs) },
  })
    .sort({ createdAt: 1 })
    .limit(limit)
    .select("_id tenantId")
    .lean();
  let expired = 0;
  for (const row of rows) {
    const result = await expirePendingEnrolmentIfUnpaid({ tenantId: row.tenantId, schemeId: row._id, graceMs });
    if (result.expired) expired += 1;
  }
  return { scanned: rows.length, expired };
}
