/**
 * The alerts staff get, one function per event. Each runs after the triggering change has been
 * saved, looks up what it needs to describe it, and calls notifyStaff(). None of them throw.
 */
import { logger } from "../../config/logger.js";
import { Permission } from "../../constants/permissions.js";
import { StaffNotificationType } from "../../models/staff-notification.models.js";
import { notifyStaff } from "./staff-notification.service.js";

const rupees = (paise) => `₹${Math.round(Number(paise ?? 0) / 100).toLocaleString("en-IN")}`;

async function customerName(tenantId, customerId) {
  if (!customerId) return "A customer";
  try {
    const { Customer } = await import("../../models/index.js");
    const row = await Customer.findOne({ _id: customerId, tenantId }).select("name").lean();
    return row?.name?.trim() || "A customer";
  } catch {
    return "A customer";
  }
}

function safely(label, fn) {
  return (...args) => {
    Promise.resolve()
      .then(() => fn(...args))
      .catch((err) => logger.warn({ err: err?.message, alert: label }, "Staff alert skipped"));
  };
}

/** A customer raised a support ticket (also shown as a live toast with sound). */
export const alertSupportTicketCreated = safely("support-new", async (ticket) => {
  const name = await customerName(ticket.tenantId, ticket.customerId);
  await notifyStaff({
    tenantId: ticket.tenantId,
    branchId: ticket.branchId ?? null,
    type: StaffNotificationType.SUPPORT_TICKET_NEW,
    title: `New support ticket from ${name}`,
    body: `${ticket.ticketNumber} · ${ticket.subject}`,
    link: `/support?ticket=${ticket._id}`,
    permission: Permission.GRIEVANCE_READ,
    entityType: "GRIEVANCE",
    entityId: ticket._id,
    dedupeKey: `grievance-new:${ticket._id}`,
  }, { wait: true });
});

/** A customer replied on their ticket. */
export const alertSupportTicketReply = safely("support-reply", async (ticket, messageAt) => {
  const name = await customerName(ticket.tenantId, ticket.customerId);
  await notifyStaff({
    tenantId: ticket.tenantId,
    branchId: ticket.branchId ?? null,
    type: StaffNotificationType.SUPPORT_TICKET_REPLY,
    title: `${name} replied on ${ticket.ticketNumber}`,
    body: ticket.subject,
    link: `/support?ticket=${ticket._id}`,
    permission: Permission.GRIEVANCE_READ,
    entityType: "GRIEVANCE",
    entityId: ticket._id,
    dedupeKey: `grievance-reply:${ticket._id}:${new Date(messageAt ?? Date.now()).getTime()}`,
  }, { wait: true });
});

/** An online (PhonePe) scheme payment or payment-link payment succeeded. */
export const alertOnlinePaymentReceived = safely("online-payment", async (payment) => {
  const name = await customerName(payment.tenantId, payment.customerId);
  await notifyStaff({
    tenantId: payment.tenantId,
    branchId: payment.branchId ?? null,
    type: StaffNotificationType.ONLINE_PAYMENT_RECEIVED,
    title: `${rupees(payment.amountPaise)} received online from ${name}`,
    body: payment.receiptNumber ? `Receipt ${payment.receiptNumber}` : null,
    link: `/collections?q=${encodeURIComponent(payment.receiptNumber ?? payment._id)}`,
    permission: Permission.PAYMENT_READ,
    entityType: "PAYMENT",
    entityId: payment._id,
    dedupeKey: `payment-success:${payment._id}`,
  }, { wait: true });
});

/** An online store order was paid. */
export const alertStoreOrderPaid = safely("store-order", async ({ tenantId, orderId, orderNumber, customerId, amountPaise }) => {
  const name = await customerName(tenantId, customerId);
  await notifyStaff({
    tenantId,
    type: StaffNotificationType.STORE_ORDER_PAID,
    title: `New store order ${orderNumber ?? ""} paid · ${rupees(amountPaise)}`.replace("  ", " "),
    body: `From ${name}`,
    link: `/ecommerce/orders/${orderId}`,
    permission: Permission.ECOMMERCE_READ,
    entityType: "ECOMMERCE_ORDER",
    entityId: orderId,
    dedupeKey: `store-order-paid:${orderId}`,
  }, { wait: true });
});

/** A customer submitted KYC from the app. */
export const alertKycSubmitted = safely("kyc", async ({ tenantId, branchId, customerId, name }) => {
  await notifyStaff({
    tenantId,
    branchId: branchId ?? null,
    type: StaffNotificationType.KYC_SUBMITTED,
    title: `${name || "A customer"} submitted KYC`,
    body: "Check the documents and verify",
    link: `/customers/${customerId}`,
    permission: Permission.CUSTOMER_KYC,
    entityType: "CUSTOMER",
    entityId: customerId,
    dedupeKey: `kyc-submitted:${customerId}:${new Date().toISOString().slice(0, 16)}`,
  }, { wait: true });
});

/** A customer asked to redeem a matured scheme. */
export const alertRedemptionRequested = safely("redemption", async (redemption) => {
  const name = await customerName(redemption.tenantId, redemption.customerId);
  await notifyStaff({
    tenantId: redemption.tenantId,
    branchId: redemption.branchId ?? null,
    type: StaffNotificationType.REDEMPTION_REQUESTED,
    title: `${name} requested a redemption`,
    body: "Review and approve in Maturity & redemption",
    link: "/maturity?view=queue",
    permission: Permission.REDEMPTION_READ,
    entityType: "REDEMPTION",
    entityId: redemption._id,
    dedupeKey: `redemption-requested:${redemption._id}`,
  }, { wait: true });
});

/** A staff member handed cash over; someone needs to accept it. */
export const alertCashHandoverSubmitted = safely("cash-handover", async (handover, staffName) => {
  await notifyStaff({
    tenantId: handover.tenantId,
    branchId: handover.branchId ?? null,
    type: StaffNotificationType.CASH_HANDOVER_SUBMITTED,
    title: `${staffName || "A staff member"} handed over ${rupees(handover.amountPaise ?? handover.declaredAmountPaise)}`,
    body: "Waiting for you to accept",
    link: "/cash-control",
    permission: Permission.CASH_HANDOVER_ACCEPT,
    entityType: "CASH_HANDOVER",
    entityId: handover._id,
    dedupeKey: `cash-handover:${handover._id}`,
  }, { wait: true });
});
