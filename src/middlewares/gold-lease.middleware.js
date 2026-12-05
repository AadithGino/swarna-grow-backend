import { AppError } from "../lib/app-error.js";
import { GoldLease, Tenant } from "../models/index.js";
import { attachSubscriptionCatalogPlan } from "../lib/subscription-plan-for-tenant.js";
import { goldLeaseEntitled } from "../services/gold-lease.service.js";

/**
 * Gold Lease is a per-tenant custom module. Fail closed unless the tenant is entitled.
 * With `allowExisting`, tenants that already have leases keep read / credit / close access even if
 * the feature was later switched off — running leases must still be serviced.
 */
export function requireGoldLease({ allowExisting = false } = {}) {
  return async (req, _res, next) => {
    try {
      let tenant = req.tenant;
      if (!tenant) {
        const row = await Tenant.findById(req.auth.tenantId).lean();
        tenant = row ? await attachSubscriptionCatalogPlan(row) : null;
      }
      if (tenant && goldLeaseEntitled(tenant)) return next();
      if (allowExisting && (await GoldLease.exists({ tenantId: req.auth.tenantId }))) return next();
      throw new AppError("GOLD_LEASE_DISABLED", "Gold Lease is not available for this jeweller.", 403);
    } catch (error) {
      next(error);
    }
  };
}
