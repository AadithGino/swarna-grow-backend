import { ROLE_SCOPE } from "../constants/permissions.js";
import { errors } from "../lib/app-error.js";
import { assertEcommerceCatalogWrite } from "../lib/ecommerce-access.js";
import { sendSuccess } from "../lib/response.js";
import {
  applyAutoRatesForTenant,
  describeAutoRates,
  describeDigitalMetalsAutoRates,
  saveAutoRateSection,
  saveDigitalMetalsAutoRates,
} from "../services/auto-rates.service.js";

export const getAutoRates = async (req, res) => sendSuccess(res, await describeAutoRates(req.auth.tenantId));

/** Save one section, then apply today's board straight away so the jeweller does not wait for the next tick. */
export const putAutoRates = (section) => async (req, res) => {
  if (section === "ecommerce") assertEcommerceCatalogWrite(req.tenant);
  // Automatic scheme rates are tenant-wide, so they need tenant-level access (same rule as publishing one).
  if (section === "scheme" && (ROLE_SCOPE[req.auth?.role] ?? "BRANCH") === "BRANCH") {
    throw errors.forbidden("Automatic gold rates apply to every branch and need tenant-level access.");
  }
  await saveAutoRateSection(req, section, req.body);
  const applied = req.body.enabled ? await applyAutoRatesForTenant(req.auth.tenantId) : null;
  return sendSuccess(res, { ...(await describeAutoRates(req.auth.tenantId)), applied: applied?.[section] ?? null });
};

export const getDigitalMetalsAutoRates = async (req, res) =>
  sendSuccess(res, await describeDigitalMetalsAutoRates(req.auth.tenantId));

export const putDigitalMetalsAutoRates = async (req, res) => {
  await saveDigitalMetalsAutoRates(req, req.body);
  const applied = req.body.enabled ? await applyAutoRatesForTenant(req.auth.tenantId) : null;
  return sendSuccess(res, {
    ...(await describeDigitalMetalsAutoRates(req.auth.tenantId)),
    applied: applied?.digitalMetals ?? null,
  });
};
