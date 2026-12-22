import { buildCollectionReport } from "./collection.report.js";
import { buildOutstandingReport } from "./outstanding.report.js";
import { buildEnrolmentReport } from "./enrolment.report.js";
import { buildStaffPerformanceReport } from "./staff-performance.report.js";
import { buildSchemeRegisterReport } from "./scheme-register.report.js";
import { buildDefaulterReport } from "./defaulter.report.js";
import { buildMaturityRedemptionReport } from "./maturity-redemption.report.js";
import { buildGoldAccrualReport } from "./gold-accrual.report.js";
import { buildCustomerLedgerReport } from "./customer-ledger.report.js";
import { buildCashHandoverReport } from "./cash-handover.report.js";
import { buildReminderDeliveryReport } from "./reminder-delivery.report.js";
import { buildBranchPerformanceReport } from "./branch-performance.report.js";
import { buildSchemePerformanceReport } from "./scheme-performance.report.js";
import { buildCustomerPerformanceReport } from "./customer-performance.report.js";
import {
  buildEcommerceOrdersFulfilmentReport,
  buildEcommerceProductsReport,
  buildEcommerceSalesReport,
} from "./ecommerce-workspace.report.js";
import {
  buildDigitalMetalsHoldingsReport,
  buildDigitalMetalsOrdersReport,
  buildDigitalMetalsRedemptionReport,
  buildDigitalMetalsTradingReport,
} from "./digital-metals-workspace.report.js";

const REPORT_BUILDERS = {
  COLLECTION: buildCollectionReport,
  OUTSTANDING: buildOutstandingReport,
  ENROLMENT: buildEnrolmentReport,
  STAFF_PERFORMANCE: buildStaffPerformanceReport,
  SCHEME_REGISTER: buildSchemeRegisterReport,
  DEFAULTER: buildDefaulterReport,
  MATURITY_REDEMPTION: buildMaturityRedemptionReport,
  GOLD_ACCRUAL: buildGoldAccrualReport,
  CUSTOMER_LEDGER: buildCustomerLedgerReport,
  CASH_HANDOVER: buildCashHandoverReport,
  REMINDER_DELIVERY: buildReminderDeliveryReport,
  BRANCH_PERFORMANCE: buildBranchPerformanceReport,
  SCHEME_PERFORMANCE: buildSchemePerformanceReport,
  CUSTOMER_PERFORMANCE: buildCustomerPerformanceReport,
  ECOMMERCE_SALES: buildEcommerceSalesReport,
  ECOMMERCE_ORDERS_FULFILMENT: buildEcommerceOrdersFulfilmentReport,
  ECOMMERCE_PRODUCTS: buildEcommerceProductsReport,
  DIGITAL_METALS_TRADING: buildDigitalMetalsTradingReport,
  DIGITAL_METALS_ORDERS: buildDigitalMetalsOrdersReport,
  DIGITAL_METALS_HOLDINGS: buildDigitalMetalsHoldingsReport,
  DIGITAL_METALS_REDEMPTION: buildDigitalMetalsRedemptionReport,
};

export async function buildAdminReport(req, reportKey) {
  const builder = REPORT_BUILDERS[reportKey];
  if (!builder) return null;
  return builder(req);
}
