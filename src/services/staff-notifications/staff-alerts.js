/**
 * The alerts staff get, one function per event. Each runs after the triggering change has been
 * saved, looks up what it needs to describe it, and calls notifyStaff(). None of them throw.
 */
import { logger } from "../../config/logger.js";
import { Permission } from "../../constants/permissions.js";
import { StaffNotificationType } from "../../models/staff-notification.models.js";
import { notifyStaff, trackStaffWork } from "./staff-notification.service.js";

const rupees = (paise) => `₹${Math.round(Number(paise ?? 0) / 100).toLocaleString("en-IN")}`;

function gramsFromUg(ug) {
  const grams = Number(ug ?? 0) / 1_000_000;
  return `${grams.toLocaleString("en-IN", { maximumFractionDigits: 6 })} g`;
}

function metalName(metal) {
  return metal === "SILVER" ? "silver" : "gold";
}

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
    trackStaffWork(
      Promise.resolve()
        .then(() => fn(...args))
        .catch((err) => logger.warn({ err: err?.message, alert: label }, "Staff alert skipped")),
    );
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

/** An online digital-metal purchase was credited. Counter cash is skipped. */
export const alertDigitalMetalPurchase = safely("dm-buy", async ({ tenantId, orderId }) => {
  const { DigitalMetalBuyOrder } = await import("../../models/index.js");
  const order = await DigitalMetalBuyOrder.findOne({ _id: orderId, tenantId }).select("customerId branchId metal quantityUg totalPayablePaise assisted").lean();
  if (!order || order.assisted) return;
  const name = await customerName(tenantId, order.customerId);
  await notifyStaff({
    tenantId,
    branchId: order.branchId ?? null,
    type: StaffNotificationType.DIGITAL_METAL_PURCHASE,
    title: `${rupees(order.totalPayablePaise)} digital ${metalName(order.metal)} purchase from ${name}`,
    body: gramsFromUg(order.quantityUg),
    link: "/digital-metals/purchases",
    permission: Permission.DIGITAL_METALS_READ,
    entityType: "DIGITAL_METAL_BUY_ORDER",
    entityId: order._id,
    dedupeKey: `dm-buy:${order._id}`,
  }, { wait: true });
});

/** A customer placed a digital-metal sell. Counter and cash payouts are skipped. */
export const alertDigitalMetalSell = safely("dm-sell", async (order) => {
  if (!order || order.assisted || order.payoutMethod === "CASH") return;
  const name = await customerName(order.tenantId, order.customerId);
  await notifyStaff({
    tenantId: order.tenantId,
    branchId: order.branchId ?? null,
    type: StaffNotificationType.DIGITAL_METAL_SELL,
    title: `${name} wants to sell ${gramsFromUg(order.quantityUg)} ${metalName(order.metal)}`,
    body: `They receive ${rupees(order.settlementPaise)}`,
    link: "/digital-metals/sells",
    permission: Permission.DIGITAL_METALS_READ,
    entityType: "DIGITAL_METAL_SELL_ORDER",
    entityId: order._id,
    dedupeKey: `dm-sell:${order._id}`,
  }, { wait: true });
});

/** A customer asked to redeem gold from their wallet. */
export const alertWalletRedemption = safely("wallet-redemption", async (order) => {
  if (!order) return;
  const name = await customerName(order.tenantId, order.customerId);
  const how = order.fulfilmentMode === "DELIVERY" ? "Delivery" : "Store pickup";
  await notifyStaff({
    tenantId: order.tenantId,
    branchId: order.branchId ?? null,
    type: StaffNotificationType.WALLET_REDEMPTION_REQUESTED,
    title: `${name} requested a wallet redemption`,
    body: `${gramsFromUg(order.quantityUg)} ${metalName(order.metal)} · ${how}`,
    link: "/digital-metals/redemption/orders",
    permission: Permission.DIGITAL_METALS_READ,
    entityType: "DIGITAL_METAL_REDEMPTION_ORDER",
    entityId: order._id,
    dedupeKey: `dm-redeem:${order._id}`,
  }, { wait: true });
});

/** The making charge on a wallet redemption was paid online. */
export const alertDigitalMetalRedemptionChargePaid = safely("dm-redeem-charge", async ({ tenantId, orderId }) => {
  const { DigitalMetalRedemptionOrder } = await import("../../models/index.js");
  const order = await DigitalMetalRedemptionOrder.findOne({ _id: orderId, tenantId }).select("customerId branchId chargeTotalPaise").lean();
  if (!order) return;
  const name = await customerName(tenantId, order.customerId);
  await notifyStaff({
    tenantId,
    branchId: order.branchId ?? null,
    type: StaffNotificationType.DIGITAL_METAL_REDEMPTION_CHARGE_PAID,
    title: `${rupees(order.chargeTotalPaise)} redemption charge received from ${name}`,
    body: "Wallet redemption",
    link: "/digital-metals/redemption/orders",
    permission: Permission.DIGITAL_METALS_READ,
    entityType: "DIGITAL_METAL_REDEMPTION_ORDER",
    entityId: order._id,
    dedupeKey: `dm-redeem-charge:${order._id}`,
  }, { wait: true });
});

/** A customer started a gold lease in the app. Staff-created leases are skipped. */
export const alertGoldLeaseStarted = safely("gold-lease", async (lease) => {
  if (!lease || lease.channel !== "CUSTOMER_APP") return;
  const name = await customerName(lease.tenantId, lease.customerId);
  await notifyStaff({
    tenantId: lease.tenantId,
    branchId: lease.branchId ?? null,
    type: StaffNotificationType.GOLD_LEASE_STARTED,
    title: `${name} started gold lease ${lease.leaseNumber}`,
    body: `${gramsFromUg(lease.quantityUg)} until ${lease.maturityDate}`,
    link: "/digital-metals/leases",
    permission: Permission.GOLD_LEASE_READ,
    entityType: "GOLD_LEASE",
    entityId: lease._id,
    dedupeKey: `gold-lease:${lease._id}`,
  }, { wait: true });
});

/** A visitor sent an Aira Gold sell quote from the website. */
export const alertAiraSellQuote = safely("aira-sell", async (quote) => {
  if (!quote) return;
  const grams = (Number(quote.gramsMilli) / 1000).toLocaleString("en-IN", { maximumFractionDigits: 3 });
  await notifyStaff({
    tenantId: quote.tenantId,
    type: StaffNotificationType.AIRA_SELL_QUOTE,
    title: `Sell quote for ${grams} g gold`,
    body: `${quote.mobile} · they receive ${rupees(quote.payoutPaise)}`,
    link: "/sell-quotes",
    permission: Permission.CUSTOMER_READ,
    entityType: "AIRA_SELL_QUOTE",
    entityId: quote._id,
    dedupeKey: `aira-sell:${quote._id}`,
  }, { wait: true });
});
