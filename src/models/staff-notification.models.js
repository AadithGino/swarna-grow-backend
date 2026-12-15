import mongoose from "mongoose";
import { baseOptions, stringId } from "./schema-helpers.js";

export const StaffNotificationType = Object.freeze({
  SUPPORT_TICKET_NEW: "SUPPORT_TICKET_NEW",
  SUPPORT_TICKET_REPLY: "SUPPORT_TICKET_REPLY",
  ONLINE_PAYMENT_RECEIVED: "ONLINE_PAYMENT_RECEIVED",
  STORE_ORDER_PAID: "STORE_ORDER_PAID",
  KYC_SUBMITTED: "KYC_SUBMITTED",
  REDEMPTION_REQUESTED: "REDEMPTION_REQUESTED",
  CASH_HANDOVER_SUBMITTED: "CASH_HANDOVER_SUBMITTED",
  DIGITAL_METAL_PURCHASE: "DIGITAL_METAL_PURCHASE",
  DIGITAL_METAL_SELL: "DIGITAL_METAL_SELL",
  WALLET_REDEMPTION_REQUESTED: "WALLET_REDEMPTION_REQUESTED",
  DIGITAL_METAL_REDEMPTION_CHARGE_PAID: "DIGITAL_METAL_REDEMPTION_CHARGE_PAID",
  GOLD_LEASE_STARTED: "GOLD_LEASE_STARTED",
  AIRA_SELL_QUOTE: "AIRA_SELL_QUOTE",
});

export const STAFF_NOTIFICATION_RETENTION_DAYS = 60;

/**
 * An alert for a jeweller's admin staff (the bell in the admin panel). Shared by everyone at the
 * jeweller who may see it: `permission` is required to see it, and when `branchId` is set,
 * branch-scoped staff only see their own branch's alerts. `readBy` holds staff ids who read it.
 */
const staffNotificationSchema = new mongoose.Schema({
  _id: stringId("snt"),
  tenantId: { type: String, required: true },
  branchId: { type: String, default: null },
  type: { type: String, required: true, enum: Object.values(StaffNotificationType) },
  title: { type: String, required: true, maxlength: 140 },
  body: { type: String, default: null, maxlength: 400 },
  /** Admin path to open, e.g. "/support?ticket=grv_…". */
  link: { type: String, default: null, maxlength: 300 },
  permission: { type: String, required: true },
  entityType: { type: String, default: null },
  entityId: { type: String, default: null },
  /** Same event never notifies twice (e.g. a webhook retried). */
  dedupeKey: { type: String, default: null },
  readBy: { type: [String], default: [] },
  expiresAt: { type: Date, required: true },
}, baseOptions);

staffNotificationSchema.index({ tenantId: 1, createdAt: -1 });
staffNotificationSchema.index(
  { tenantId: 1, dedupeKey: 1 },
  { unique: true, partialFilterExpression: { dedupeKey: { $type: "string" } } },
);
staffNotificationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const StaffNotification = mongoose.model("StaffNotification", staffNotificationSchema);
