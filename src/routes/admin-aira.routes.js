import { Router } from "express";
import { asyncHandler } from "../lib/async-handler.js";
import { guarded } from "../lib/route.js";
import { Permission } from "../constants/permissions.js";
import { validate } from "../middlewares/validation.middleware.js";
import { requireAiraTenant } from "../middlewares/aira.middleware.js";
import { airaSellQuoteIdParam, airaSellQuoteListQuery } from "../validators/aira.validators.js";
import * as controller from "../controllers/aira.controller.js";

/** Aira Gold website sell quotes. Mounted under /admin. */
export const adminAiraRouter = Router();
const airaOnly = requireAiraTenant();

adminAiraRouter.get(
  "/aira/sell-quotes",
  ...guarded(
    Permission.CUSTOMER_READ,
    airaOnly,
    validate({ query: airaSellQuoteListQuery }),
    asyncHandler(controller.adminListSellQuotes),
  ),
);
adminAiraRouter.post(
  "/aira/sell-quotes/:quoteId/contact",
  ...guarded(
    Permission.CUSTOMER_WRITE,
    airaOnly,
    validate({ params: airaSellQuoteIdParam }),
    asyncHandler(controller.adminContactSellQuote),
  ),
);
