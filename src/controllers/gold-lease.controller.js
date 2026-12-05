import { sendList, sendSuccess } from "../lib/response.js";
import * as svc from "../services/gold-lease.service.js";

/* Admin */
export const adminGetSettings = async (req, res) => sendSuccess(res, await svc.getGoldLeaseSettings(req));
export const adminPatchSettings = async (req, res) => sendSuccess(res, await svc.patchGoldLeaseSettings(req));
export const adminSummary = async (req, res) => sendSuccess(res, await svc.getLeaseSummaryForAdmin(req));
export const adminCustomerOverview = async (req, res) => sendSuccess(res, await svc.getCustomerLeaseOverviewForAdmin(req));
export const adminQuote = async (req, res) => sendSuccess(res, await svc.quoteLeaseForAdmin(req));
export const adminCreate = async (req, res) => sendSuccess(res, await svc.createLeaseForAdmin(req), {}, 201);
export const adminList = async (req, res) => sendList(res, await svc.listLeasesForAdmin(req));
export const adminGet = async (req, res) => sendSuccess(res, await svc.getLeaseForAdmin(req));
export const adminCloseQuote = async (req, res) => sendSuccess(res, await svc.closeQuoteForAdmin(req));
export const adminClose = async (req, res) => sendSuccess(res, await svc.closeLeaseForAdmin(req));
export const adminReturnsDue = async (req, res) => sendList(res, await svc.listReturnsDue(req));
export const adminCreditLine = async (req, res) => sendSuccess(res, await svc.creditLeaseReturnLine(req));

/* Customer app */
export const customerCapability = async (req, res) => sendSuccess(res, await svc.getLeaseCapabilityForCustomer(req));
export const customerQuote = async (req, res) => sendSuccess(res, await svc.quoteLeaseForCustomer(req));
export const customerCreate = async (req, res) => sendSuccess(res, await svc.createLeaseForCustomer(req), {}, 201);
export const customerList = async (req, res) => sendList(res, await svc.listLeasesForCustomer(req));
export const customerGet = async (req, res) => sendSuccess(res, await svc.getLeaseForCustomer(req));
export const customerCloseQuote = async (req, res) => sendSuccess(res, await svc.closeQuoteForCustomer(req));
export const customerClose = async (req, res) => sendSuccess(res, await svc.closeLeaseForCustomer(req));
