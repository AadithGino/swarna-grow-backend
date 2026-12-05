import mongoose from "mongoose";
import { baseOptions, integerField, stringId, tenantField } from "./schema-helpers.js";

const DATE_STRING = /^\d{4}-\d{2}-\d{2}$/;
const dateString = (options = {}) => ({ type: String, match: DATE_STRING, ...options });

export const GOLD_LEASE_STATUSES = Object.freeze(["ACTIVE", "MATURED", "CLOSED_EARLY"]);
export const GOLD_LEASE_LINE_STATUSES = Object.freeze(["SCHEDULED", "CREDITED", "CANCELLED"]);
export const GOLD_LEASE_LINE_KINDS = Object.freeze(["STUB_PLUS_MONTH", "MONTH", "FINAL_STUB", "EARLY_CLOSE"]);

/** Per-tenant Gold Lease settings (one document per tenant, optimistic `version`). */
const goldLeaseSettingsSchema = new mongoose.Schema(
  {
    _id: stringId("glset"),
    tenantId: { type: String, required: true },
    termMonths: integerField({ default: 11, min: 1, max: 60 }),
    minQuantityUg: integerField({ default: 10_000_000, min: 1_000 }),
    monthlyBps: integerField({ default: 150, min: 1, max: 1_000 }),
    payAccruedOnEarlyClose: { type: Boolean, default: true },
    customerSelfServe: { type: Boolean, default: true },
    termsText: { type: String, default: "", maxlength: 20_000 },
    termsVersion: { type: String, default: "GL-1", maxlength: 40 },
    version: integerField({ default: 1, min: 1 }),
    updatedBy: { type: String, default: null },
  },
  baseOptions,
);
goldLeaseSettingsSchema.index({ tenantId: 1 }, { unique: true });

const goldLeaseSchema = new mongoose.Schema(
  {
    _id: stringId("gls"),
    tenantId: tenantField,
    customerId: { type: String, required: true },
    branchId: { type: String, default: null },
    leaseNumber: { type: String, required: true },
    walletId: { type: String, required: true },
    metal: { type: String, enum: ["GOLD"], required: true },
    finenessPpm: integerField({ required: true, min: 1 }),
    quantityUg: integerField({ required: true, min: 1 }),
    startDate: dateString({ required: true }),
    maturityDate: dateString({ required: true }),
    rateVersionId: { type: String, required: true },
    buyRatePerGramPaise: integerField({ required: true, min: 1 }),
    valuePaise: integerField({ required: true, min: 1 }),
    monthlyBps: integerField({ required: true, min: 1 }),
    monthlyBonusPaise: integerField({ required: true, min: 0 }),
    termMonths: integerField({ required: true, min: 1 }),
    payAccruedOnEarlyClose: { type: Boolean, required: true },
    reservationIdempotencyKey: { type: String, required: true },
    status: { type: String, enum: GOLD_LEASE_STATUSES, default: "ACTIVE", required: true },
    channel: { type: String, enum: ["ADMIN", "CUSTOMER_APP"], required: true },
    termsVersion: { type: String, default: null },
    termsAcceptedAt: { type: Date, default: null },
    createdBy: { type: String, required: true },
    createdByType: { type: String, enum: ["USER", "CUSTOMER"], required: true },
    remarks: { type: String, default: "", maxlength: 500 },
    closedAt: { type: Date, default: null },
    closedBy: { type: String, default: null },
    closedByType: { type: String, enum: ["USER", "CUSTOMER", "SYSTEM", null], default: null },
    closeDate: dateString({ default: null }),
    closeReason: { type: String, default: "", maxlength: 500 },
    releasedAt: { type: Date, default: null },
    /** Sum of non-cancelled schedule lines. */
    scheduledPaise: integerField({ default: 0, min: 0 }),
    creditedPaise: integerField({ default: 0, min: 0 }),
    creditedUg: integerField({ default: 0, min: 0 }),
    creditedLines: integerField({ default: 0, min: 0 }),
    idempotencyKey: { type: String, required: true },
  },
  baseOptions,
);
goldLeaseSchema.index({ tenantId: 1, idempotencyKey: 1 }, { unique: true });
goldLeaseSchema.index({ tenantId: 1, leaseNumber: 1 }, { unique: true });
goldLeaseSchema.index({ tenantId: 1, customerId: 1, status: 1, createdAt: -1 });
goldLeaseSchema.index({ tenantId: 1, status: 1, createdAt: -1 });
goldLeaseSchema.index({ status: 1, maturityDate: 1 });
goldLeaseSchema.index({ tenantId: 1, reservationIdempotencyKey: 1 }, { unique: true });

const goldLeaseScheduleLineSchema = new mongoose.Schema(
  {
    _id: stringId("glsl"),
    tenantId: tenantField,
    leaseId: { type: String, required: true },
    customerId: { type: String, required: true },
    branchId: { type: String, default: null },
    seq: integerField({ required: true, min: 1 }),
    kind: { type: String, enum: GOLD_LEASE_LINE_KINDS, required: true },
    periodStart: dateString({ required: true }),
    periodEnd: dateString({ required: true }),
    dueDate: dateString({ required: true }),
    stubDays: integerField({ default: 0, min: 0 }),
    amountPaise: integerField({ required: true, min: 0 }),
    status: { type: String, enum: GOLD_LEASE_LINE_STATUSES, default: "SCHEDULED", required: true },
    creditedAt: { type: Date, default: null },
    creditedBy: { type: String, default: null },
    creditedUg: integerField({ default: null, min: 0 }),
    creditRatePerGramPaise: integerField({ default: null, min: 1 }),
    creditRateVersionId: { type: String, default: null },
    journalId: { type: String, default: null },
    remarks: { type: String, default: "", maxlength: 500 },
    cancelledAt: { type: Date, default: null },
  },
  baseOptions,
);
goldLeaseScheduleLineSchema.index({ tenantId: 1, leaseId: 1, seq: 1 }, { unique: true });
goldLeaseScheduleLineSchema.index({ tenantId: 1, status: 1, dueDate: 1 });
goldLeaseScheduleLineSchema.index({ tenantId: 1, customerId: 1, status: 1 });

export const GoldLeaseSettings = mongoose.model("GoldLeaseSettings", goldLeaseSettingsSchema);
export const GoldLease = mongoose.model("GoldLease", goldLeaseSchema);
export const GoldLeaseScheduleLine = mongoose.model("GoldLeaseScheduleLine", goldLeaseScheduleLineSchema);
