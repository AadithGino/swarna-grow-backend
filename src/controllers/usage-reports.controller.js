import { z } from "zod";
import { sendSuccess } from "../lib/response.js";
import { effectiveScope } from "../lib/query-filters.js";
import { AppError } from "../lib/app-error.js";
import { Tenant } from "../models/index.js";
import { onlinePaymentsSummary, platformOnlinePayments } from "../services/online-payments-report.service.js";
import {
  listOtpEvents,
  platformOtpUsage,
  tenantOtpUsage,
} from "../services/otp-usage/otp-usage-report.service.js";

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional();
export const rangeQuery = z.object({ from: day, to: day }).passthrough();
export const onlinePaymentsQuery = rangeQuery.extend({
  branchId: z.string().min(4).max(80).optional(),
  gatewayAccountKey: z.string().trim().min(4).max(96).optional(),
});
export const otpEventsQuery = z.object({
  mobile: z.string().trim().max(20).optional(),
  cursor: z.string().max(40).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
}).passthrough();

/* ------------------------------ jeweller admin ------------------------------ */

export const onlinePayments = async (req, res) => {
  // Branch staff only ever see their own branch; others may pick one.
  const scopedBranch = effectiveScope(req).branchId ?? null;
  sendSuccess(res, await onlinePaymentsSummary({
    tenantId: req.auth.tenantId,
    branchId: scopedBranch ?? req.query.branchId ?? null,
    accountKey: req.query.gatewayAccountKey ?? null,
    from: req.query.from,
    to: req.query.to,
  }));
};

export const otpUsage = async (req, res) =>
  sendSuccess(res, await tenantOtpUsage({ tenantId: req.auth.tenantId, from: req.query.from, to: req.query.to }));

export const otpEvents = async (req, res) => {
  const page = await listOtpEvents({
    tenantId: req.auth.tenantId,
    mobile: req.query.mobile,
    cursor: req.query.cursor,
    limit: req.query.limit,
  });
  sendSuccess(res, page.data, { nextCursor: page.nextCursor });
};

/* ------------------------------ platform admin ------------------------------ */

async function assertTenant(tenantId) {
  if (!(await Tenant.exists({ _id: tenantId }))) throw new AppError("RESOURCE_NOT_FOUND", "Tenant not found.", 404);
}

export const platformOnlinePaymentsOverview = async (req, res) =>
  sendSuccess(res, await platformOnlinePayments({ from: req.query.from, to: req.query.to }));

export const platformOtpOverview = async (req, res) =>
  sendSuccess(res, await platformOtpUsage({ from: req.query.from, to: req.query.to }));

export const platformTenantOnlinePayments = async (req, res) => {
  await assertTenant(req.params.tenantId);
  sendSuccess(res, await onlinePaymentsSummary({ tenantId: req.params.tenantId, from: req.query.from, to: req.query.to }));
};

export const platformTenantOtpUsage = async (req, res) => {
  await assertTenant(req.params.tenantId);
  sendSuccess(res, await tenantOtpUsage({ tenantId: req.params.tenantId, from: req.query.from, to: req.query.to }));
};

export const platformTenantOtpEvents = async (req, res) => {
  await assertTenant(req.params.tenantId);
  const page = await listOtpEvents({
    tenantId: req.params.tenantId,
    mobile: req.query.mobile,
    cursor: req.query.cursor,
    limit: req.query.limit,
  });
  sendSuccess(res, page.data, { nextCursor: page.nextCursor });
};
