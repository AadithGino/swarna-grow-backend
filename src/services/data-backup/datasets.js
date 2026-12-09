/**
 * What goes into a jeweller's data backup. Each dataset is one Excel sheet and one JSON file.
 *
 * Fields whose path matches SENSITIVE_FIELD are never exported (passwords, tokens, OTPs, sealed
 * values, raw gateway payloads, push tokens). KYC numbers are stored masked already and ID images
 * are only upload ids, so customer rows carry no full ID numbers.
 */
import {
  AuditEvent,
  Branch,
  CashAdjustment,
  CashHandover,
  Customer,
  DigitalMetalJournal,
  DigitalMetalWallet,
  EcommerceBooking,
  EcommerceOrder,
  EcommerceProduct,
  GoldLease,
  GoldRate,
  Grievance,
  LedgerEntry,
  Payment,
  PaymentRefund,
  Redemption,
  Scheme,
  SchemePlan,
  User,
} from "../../models/index.js";

export const SENSITIVE_FIELD =
  /(password|secret|token|otp|sealed|providerpayload|exceptionpayload|signature|apikey|checkouturl|gatewayurl|fcm|claimtoken)/i;

const AUDIT_DAYS = 31;

/** @typedef {{ key: string; sheet: string; model: import("mongoose").Model<any>; filter?: (ctx: { tenantId: string; now: Date }) => object; omit?: string[] }} BackupDataset */

/** @type {BackupDataset[]} */
export const BACKUP_DATASETS = [
  { key: "branches", sheet: "Branches", model: Branch },
  { key: "staff", sheet: "Staff", model: User, omit: ["permissions", "permissionOverrides", "securityVersion"] },
  { key: "customers", sheet: "Customers", model: Customer, omit: ["securityVersion"] },
  { key: "scheme_plans", sheet: "Scheme plans", model: SchemePlan },
  { key: "schemes", sheet: "Schemes", model: Scheme },
  { key: "payments", sheet: "Payments", model: Payment },
  { key: "payment_refunds", sheet: "Refunds", model: PaymentRefund },
  { key: "ledger", sheet: "Ledger", model: LedgerEntry },
  { key: "redemptions", sheet: "Redemptions", model: Redemption },
  { key: "gold_rates", sheet: "Gold rates", model: GoldRate },
  { key: "cash_handovers", sheet: "Cash handovers", model: CashHandover },
  { key: "cash_adjustments", sheet: "Cash adjustments", model: CashAdjustment },
  { key: "store_products", sheet: "Store products", model: EcommerceProduct },
  { key: "store_orders", sheet: "Store orders", model: EcommerceOrder },
  { key: "store_bookings", sheet: "Store bookings", model: EcommerceBooking },
  { key: "digital_metal_wallets", sheet: "Digi Gold wallets", model: DigitalMetalWallet },
  { key: "digital_metal_journal", sheet: "Digi Gold journal", model: DigitalMetalJournal },
  { key: "gold_leases", sheet: "Gold leases", model: GoldLease },
  { key: "support_tickets", sheet: "Support tickets", model: Grievance },
  {
    key: "audit_log",
    sheet: "Audit log (31 days)",
    model: AuditEvent,
    filter: ({ now }) => ({ createdAt: { $gte: new Date(now.getTime() - AUDIT_DAYS * 86_400_000) } }),
    // Before/after snapshots can be large and hold internal values; the action trail is kept.
    omit: ["before", "after", "metadata"],
  },
];

function omitted(dataset, path) {
  if (SENSITIVE_FIELD.test(path)) return true;
  return (dataset.omit ?? []).some((field) => path === field || path.startsWith(`${field}.`));
}

/** Column paths for a dataset, in schema order (nested objects are dot paths). */
export function datasetColumns(dataset) {
  return Object.keys(dataset.model.schema.paths)
    .filter((path) => path !== "__v" && path !== "tenantId" && !omitted(dataset, path));
}

/** Copy of a document without sensitive or omitted fields, at any depth. */
export function cleanDocument(dataset, doc, prefix = "") {
  if (Array.isArray(doc)) return doc.map((item) => cleanDocument(dataset, item, prefix));
  if (!doc || typeof doc !== "object" || doc instanceof Date) return doc;
  if (typeof doc.toHexString === "function") return doc.toString();
  const out = {};
  for (const [key, value] of Object.entries(doc)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (key === "__v" || (!prefix && key === "tenantId") || omitted(dataset, path) || SENSITIVE_FIELD.test(key)) continue;
    out[key] = cleanDocument(dataset, value, path);
  }
  return out;
}

export function datasetFilter(dataset, ctx) {
  return { tenantId: ctx.tenantId, ...(dataset.filter ? dataset.filter(ctx) : {}) };
}
