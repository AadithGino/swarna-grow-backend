export const Permission = Object.freeze({
  CUSTOMER_READ: "customer.read", CUSTOMER_WRITE: "customer.write", CUSTOMER_KYC: "customer.kyc", CUSTOMER_BLOCK: "customer.block",
  CUSTOMER_PASSWORD_WRITE: "customer.password.write",
  PLAN_READ: "plan.read", PLAN_WRITE: "plan.write", SCHEME_READ: "scheme.read", SCHEME_WRITE: "scheme.write",
  PAYMENT_READ: "payment.read", PAYMENT_RECORD: "payment.record", PAYMENT_REVERSE: "payment.reverse",
  CASH_READ: "cash.read", CASH_HANDOVER: "cash.handover", CASH_HANDOVER_ACCEPT: "cash.handover.accept",
  REDEMPTION_READ: "redemption.read", REDEMPTION_WRITE: "redemption.write", REDEMPTION_APPROVE: "redemption.approve",
  MESSAGE_READ: "message.read", MESSAGE_SEND: "message.send", REPORT_READ: "report.read", REPORT_EXPORT: "report.export",
  STAFF_READ: "staff.read", STAFF_WRITE: "staff.write", BRANCH_READ: "branch.read", BRANCH_WRITE: "branch.write",
  GOLD_RATE_READ: "gold-rate.read", GOLD_RATE_WRITE: "gold-rate.write",
  ECOMMERCE_READ: "ecommerce.read",
  ECOMMERCE_WRITE: "ecommerce.write",
  ECOMMERCE_PAYMENT_OPERATE: "ecommerce.payment.operate",
  ECOMMERCE_REFUND_OPERATE: "ecommerce.refund.operate",
  ECOMMERCE_FULFILMENT_OPERATE: "ecommerce.fulfilment.operate",
  /** View, bill, cancel and refund advance bookings. */
  ECOMMERCE_BOOKING_OPERATE: "ecommerce.booking.operate",
  /** Publish booking policy versions and set which policy applies where. Changes what customers agree to. */
  ECOMMERCE_BOOKING_POLICY_PUBLISH: "ecommerce.booking.policy.publish",
  /** Waive the cancellation fee on a booking. Owner-only by default; an owner can grant it to a named admin. */
  ECOMMERCE_BOOKING_FEE_WAIVE: "ecommerce.booking.fee.waive",
  /** Place a store order for a customer at the counter (paid in store). */
  ECOMMERCE_ASSISTED_ORDER: "ecommerce.assisted.order",
  DIGITAL_METALS_READ: "digital-metals.read",
  DIGITAL_METALS_SETTINGS_WRITE: "digital-metals.settings.write",
  DIGITAL_METALS_RATES_WRITE: "digital-metals.rates.write",
  DIGITAL_METALS_SELL_APPROVE: "digital-metals.sell.approve",
  DIGITAL_METALS_PAYOUT_RECORD: "digital-metals.payout.record",
  DIGITAL_METALS_PAYOUT_APPROVE: "digital-metals.payout.approve",
  DIGITAL_METALS_REDEMPTION_FULFIL: "digital-metals.redemption.fulfil",
  DIGITAL_METALS_PROCUREMENT_WRITE: "digital-metals.procurement.write",
  DIGITAL_METALS_PROCUREMENT_APPROVE: "digital-metals.procurement.approve",
  DIGITAL_METALS_REPORT_READ: "digital-metals.report.read",
  DIGITAL_METALS_ADJUSTMENT_WRITE: "digital-metals.adjustment.write",
  DIGITAL_METALS_RISK_MANAGE: "digital-metals.risk.manage",
  /** Buy or sell Digi Gold for a customer at the counter; also pay cash for counter sells. */
  DIGITAL_METALS_ASSISTED_TRADE: "digital-metals.assisted.trade",
  /** View gold leases, schedules and returns due (custom Gold Lease module). */
  GOLD_LEASE_READ: "gold-lease.read",
  /** Start and close gold leases for customers, and credit monthly lease returns. */
  GOLD_LEASE_MANAGE: "gold-lease.manage",
  /** Change gold-lease terms, rates and limits. */
  GOLD_LEASE_SETTINGS_WRITE: "gold-lease.settings.write",
  SETTINGS_READ: "settings.read", SETTINGS_WRITE: "settings.write",
  GRIEVANCE_READ: "grievance.read", GRIEVANCE_REPLY: "grievance.reply", GRIEVANCE_ASSIGN: "grievance.assign", GRIEVANCE_RESOLVE: "grievance.resolve",
  AUDIT_READ: "audit.read",
});

const allPermissions = Object.values(Permission);

/**
 * Permissions no role gets by default. The tenant owner holds them through "*", and an owner can
 * grant one to a named staff member by adding it to that user's own permissions.
 */
export const OWNER_GRANTED_PERMISSIONS = Object.freeze([Permission.ECOMMERCE_BOOKING_FEE_WAIVE]);

export const ROLE_SCOPE = Object.freeze({
  TENANT_OWNER: "TENANT",
  TENANT_ADMIN: "TENANT",
  BRANCH_MANAGER: "BRANCH",
  BRANCH_STAFF: "BRANCH",
  COLLECTION_AGENT: "BRANCH",
});

export const ROLE_PERMISSIONS = Object.freeze({
  TENANT_OWNER: ["*"],
  TENANT_ADMIN: allPermissions.filter((permission) => !OWNER_GRANTED_PERMISSIONS.includes(permission)),
  BRANCH_MANAGER: allPermissions.filter((permission) => ![
    Permission.SETTINGS_WRITE,
    Permission.BRANCH_WRITE,
    Permission.CUSTOMER_BLOCK,
    Permission.ECOMMERCE_WRITE,
    Permission.ECOMMERCE_BOOKING_POLICY_PUBLISH,
    Permission.ECOMMERCE_BOOKING_FEE_WAIVE,
    Permission.DIGITAL_METALS_SETTINGS_WRITE,
    Permission.DIGITAL_METALS_RATES_WRITE,
    Permission.DIGITAL_METALS_PROCUREMENT_WRITE,
    Permission.DIGITAL_METALS_ADJUSTMENT_WRITE,
    Permission.DIGITAL_METALS_PAYOUT_APPROVE,
    Permission.GOLD_LEASE_SETTINGS_WRITE,
  ].includes(permission)),
  BRANCH_STAFF: [Permission.CUSTOMER_READ, Permission.CUSTOMER_WRITE, Permission.CUSTOMER_PASSWORD_WRITE, Permission.PLAN_READ, Permission.SCHEME_READ, Permission.SCHEME_WRITE, Permission.PAYMENT_READ, Permission.PAYMENT_RECORD, Permission.CASH_READ, Permission.CASH_HANDOVER, Permission.GRIEVANCE_READ, Permission.GRIEVANCE_REPLY],
  /** Field collector: search customers, view schemes, record cash, hand over cash — no enrol/KYC/grievances/plan admin. */
  COLLECTION_AGENT: [Permission.CUSTOMER_READ, Permission.SCHEME_READ, Permission.PAYMENT_READ, Permission.PAYMENT_RECORD, Permission.CASH_READ, Permission.CASH_HANDOVER, Permission.GOLD_RATE_READ],
});

/** Extra permissions a jeweller can switch on for collection agents (tenant.operations flags). Only honoured on /staff routes. */
export const AGENT_CAPABILITY_GRANTS = Object.freeze({
  // Register includes KYC submit so agents can capture docs when KYC-before-enrol is mandatory.
  agentCanRegisterCustomers: [Permission.CUSTOMER_WRITE, Permission.CUSTOMER_KYC],
  agentCanEnrolSchemes: [Permission.PLAN_READ, Permission.SCHEME_WRITE],
});

export function agentCapabilities(tenant) {
  const operations = tenant?.operations ?? {};
  const settings = tenant?.settings ?? {};
  const kycMandatory =
    operations.kycMandatory != null
      ? operations.kycMandatory === true
      : settings.requireKycForEnrolment === true;
  return {
    registerCustomers: operations.agentCanRegisterCustomers === true,
    enrolSchemes: operations.agentCanEnrolSchemes === true,
    kycMandatory,
  };
}

export function collectionAgentPermissions(tenant, { includeCapabilities = true } = {}) {
  const permissions = new Set(ROLE_PERMISSIONS.COLLECTION_AGENT);
  if (includeCapabilities) {
    const operations = tenant?.operations ?? {};
    for (const [flag, grants] of Object.entries(AGENT_CAPABILITY_GRANTS)) {
      if (operations[flag] === true) grants.forEach((permission) => permissions.add(permission));
    }
  }
  return [...permissions];
}
