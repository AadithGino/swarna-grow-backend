import { Router } from "express";
import { asyncHandler } from "../lib/async-handler.js";
import { guarded } from "../lib/route.js";
import { Permission } from "../constants/permissions.js";
import { validate } from "../middlewares/validation.middleware.js";
import { idempotent } from "../middlewares/idempotency.middleware.js";
import { requireGoldLease } from "../middlewares/gold-lease.middleware.js";
import {
  goldLeaseAdminCreateBody,
  goldLeaseCloseBody,
  goldLeaseCreditBody,
  goldLeaseListQuery,
  goldLeaseQuoteBody,
  goldLeaseReturnsDueQuery,
  goldLeaseSettingsPatchBody,
} from "../validators/gold-lease.validators.js";
import * as controller from "../controllers/gold-lease.controller.js";

/** Custom Gold Lease module (tenant admin). Mounted under /admin. */
export const adminGoldLeaseRouter = Router();

const entitled = requireGoldLease();
const servicing = requireGoldLease({ allowExisting: true });

adminGoldLeaseRouter.get(
  "/gold-lease/settings",
  ...guarded(Permission.GOLD_LEASE_READ, servicing, asyncHandler(controller.adminGetSettings)),
);
adminGoldLeaseRouter.patch(
  "/gold-lease/settings",
  ...guarded(
    Permission.GOLD_LEASE_SETTINGS_WRITE,
    entitled,
    validate({ body: goldLeaseSettingsPatchBody }),
    idempotent,
    asyncHandler(controller.adminPatchSettings),
  ),
);
adminGoldLeaseRouter.get(
  "/gold-lease/summary",
  ...guarded(Permission.GOLD_LEASE_READ, servicing, asyncHandler(controller.adminSummary)),
);
adminGoldLeaseRouter.get(
  "/gold-lease/customers/:customerId",
  ...guarded(Permission.GOLD_LEASE_READ, servicing, asyncHandler(controller.adminCustomerOverview)),
);
adminGoldLeaseRouter.post(
  "/gold-lease/customers/:customerId/quote",
  ...guarded(
    Permission.GOLD_LEASE_MANAGE,
    entitled,
    validate({ body: goldLeaseQuoteBody }),
    asyncHandler(controller.adminQuote),
  ),
);
adminGoldLeaseRouter.post(
  "/gold-lease/customers/:customerId/leases",
  ...guarded(
    Permission.GOLD_LEASE_MANAGE,
    entitled,
    validate({ body: goldLeaseAdminCreateBody }),
    idempotent,
    asyncHandler(controller.adminCreate),
  ),
);
adminGoldLeaseRouter.get(
  "/gold-lease/leases",
  ...guarded(
    Permission.GOLD_LEASE_READ,
    servicing,
    validate({ query: goldLeaseListQuery }),
    asyncHandler(controller.adminList),
  ),
);
adminGoldLeaseRouter.get(
  "/gold-lease/leases/:leaseId",
  ...guarded(Permission.GOLD_LEASE_READ, servicing, asyncHandler(controller.adminGet)),
);
adminGoldLeaseRouter.post(
  "/gold-lease/leases/:leaseId/close-quote",
  ...guarded(Permission.GOLD_LEASE_MANAGE, servicing, asyncHandler(controller.adminCloseQuote)),
);
adminGoldLeaseRouter.post(
  "/gold-lease/leases/:leaseId/close",
  ...guarded(
    Permission.GOLD_LEASE_MANAGE,
    servicing,
    validate({ body: goldLeaseCloseBody }),
    idempotent,
    asyncHandler(controller.adminClose),
  ),
);
adminGoldLeaseRouter.get(
  "/gold-lease/returns-due",
  ...guarded(
    Permission.GOLD_LEASE_READ,
    servicing,
    validate({ query: goldLeaseReturnsDueQuery }),
    asyncHandler(controller.adminReturnsDue),
  ),
);
adminGoldLeaseRouter.post(
  "/gold-lease/schedule-lines/:lineId/credit",
  ...guarded(
    Permission.GOLD_LEASE_MANAGE,
    servicing,
    validate({ body: goldLeaseCreditBody }),
    idempotent,
    asyncHandler(controller.adminCreditLine),
  ),
);
