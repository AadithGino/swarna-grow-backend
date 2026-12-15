import { AIRA_TENANT_CODE } from "../services/aira-gold.service.js";
import { errors } from "../lib/app-error.js";
import { Tenant } from "../models/index.js";

/** Sell quotes belong to the Aira Gold shop only. */
export function requireAiraTenant() {
  return async (req, _res, next) => {
    const tenant = await Tenant.findOne({ _id: req.auth.tenantId, code: AIRA_TENANT_CODE }).select("_id").lean();
    if (!tenant) return next(errors.forbidden("Sell quotes are not enabled for this jewellery."));
    return next();
  };
}
