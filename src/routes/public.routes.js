import { Router } from "express";
import * as auth from "../controllers/auth.controller.js";
import * as payment from "../controllers/payment.controller.js";
import * as upload from "../controllers/upload.controller.js";
import { Branch } from "../models/index.js";
import { asyncHandler } from "../lib/async-handler.js";
import { idempotent } from "../middlewares/idempotency.middleware.js";
import {
  loginRateLimit,
  otpRequestRateLimit,
  otpVerifyRateLimit,
  publicRateLimit,
  tenantResolveRateLimit,
} from "../middlewares/security.middleware.js";
import { validate } from "../middlewares/validation.middleware.js";
import {
  customerPasswordLoginBody, otpRequestBody, otpVerifyBody, publicPaymentInitiateBody, publicSetPasswordBody, signupPaymentBody, signupSelectPlanBody, signupStartBody, signupVerifyBody,
} from "../validators/common.validators.js";
import { sendSuccess } from "../lib/response.js";
import { getAppConfig } from "../services/platform.service.js";
import { requireSignupToken, requireSignupTokenForStatus } from "../middlewares/signup-auth.middleware.js";
import * as demoController from "../controllers/demo.controller.js";
import * as dataBackup from "../controllers/data-backup.controller.js";
import { backupLinkParams } from "../validators/data-backup.validators.js";
import * as landingDemoController from "../controllers/landing-demo-request.controller.js";
import { demoExchangeSessionBody, demoPublicIdParam } from "../validators/demo.validators.js";
import { landingDemoRequestBody } from "../validators/landing-demo.validators.js";
import { getPublicLegalPage } from "../services/legal-pages.service.js";
import * as aira from "../controllers/aira.controller.js";
import { airaSellQuoteBody } from "../validators/aira.validators.js";
import { publicLegalPageParams } from "../validators/legal-pages.validators.js";

export const publicRouter = Router(); publicRouter.use(publicRateLimit);
publicRouter.get("/app-config", asyncHandler(async (_req, res) => sendSuccess(res, await getAppConfig())));
publicRouter.get("/aira/gold-rate", asyncHandler(aira.publicGoldRate));
publicRouter.post("/aira/sell-quotes", validate({ body: airaSellQuoteBody }), asyncHandler(aira.publicCreateSellQuote));
// Backup download page: the emailed link code is the only key (stored hashed; can be turned off).
publicRouter.get("/backups/:code", loginRateLimit, validate({ params: backupLinkParams }), asyncHandler(dataBackup.publicDetails));
publicRouter.post("/backups/:code/download", loginRateLimit, validate({ params: backupLinkParams }), asyncHandler(dataBackup.publicDownload));
publicRouter.post(
  "/landing-demo-requests",
  loginRateLimit,
  validate({ body: landingDemoRequestBody }),
  idempotent,
  asyncHandler(landingDemoController.submitPublic),
);
publicRouter.get("/auth/password-policy", (_req, res) => sendSuccess(res, { minLength: 4, maxLength: 128, numericOnly: true, requireUppercase: false, requireLowercase: false, requireNumber: true, requireSymbol: false }));
publicRouter.post("/auth/otp/request", otpRequestRateLimit, validate({ body: otpRequestBody }), idempotent, asyncHandler(auth.requestOtp));
publicRouter.post("/auth/otp/verify", otpVerifyRateLimit, validate({ body: otpVerifyBody }), idempotent, asyncHandler(auth.verifyOtp));
publicRouter.post("/auth/login-password", loginRateLimit, validate({ body: customerPasswordLoginBody }), asyncHandler(auth.loginCustomerPassword));
publicRouter.post("/auth/set-password", validate({ body: publicSetPasswordBody }), asyncHandler(auth.setPassword));
publicRouter.get("/tenants/resolve", tenantResolveRateLimit, asyncHandler(auth.resolveTenant));
publicRouter.get("/tenants/:tenantId/branches", asyncHandler(async (req, res) => sendSuccess(res, await Branch.find({ tenantId: req.params.tenantId, active: true }).select("_id code name address mobile").lean())));
publicRouter.post("/signup/start", validate({ body: signupStartBody }), idempotent, asyncHandler(auth.signupStart));
publicRouter.post("/signup/verify-otp", validate({ body: signupVerifyBody }), idempotent, asyncHandler(auth.signupVerify));
publicRouter.get("/signup/plans", asyncHandler(auth.signupPlans));
publicRouter.post("/signup/:signupId/select-plan", requireSignupToken, validate({ body: signupSelectPlanBody }), idempotent, asyncHandler(auth.selectSignupPlan));
publicRouter.post("/signup/:signupId/payment/initiate", requireSignupToken, validate({ body: signupPaymentBody }), idempotent, asyncHandler(auth.signupPayment));
publicRouter.get("/signup/:signupId/status", requireSignupTokenForStatus, asyncHandler(auth.signupStatus));
publicRouter.get("/signup/check-availability", asyncHandler(auth.checkAvailability));
publicRouter.get("/pay/:linkToken", asyncHandler(payment.publicLink));
publicRouter.post("/pay/:linkToken/initiate", validate({ body: publicPaymentInitiateBody }), idempotent, asyncHandler(payment.initiatePublic));
publicRouter.get("/pay/:linkToken/status", asyncHandler(payment.publicStatus));
publicRouter.get("/uploads/:uploadId", asyncHandler(upload.publicDownload));
// Public Terms / Privacy Policy per jeweller (template from operations toggles, or the platform-set custom HTML).
publicRouter.get("/legal/:tenantCode/:kind", validate({ params: publicLegalPageParams }), asyncHandler(async (req, res) => {
  const page = await getPublicLegalPage(req.params.tenantCode, req.params.kind);
  res.set("Cache-Control", "public, max-age=300");
  return sendSuccess(res, page);
}));

// --- Demo Builder: public share-link entry (plan section 6.2). No auth — gated by the link's
// own secret, not a session; demoPublicEntryEnabled()/demoBuilderEnabled() are read inside the
// services, not enforced as route-level flags, so an operator-created demo keeps working even
// if the flag that gates self-service creation is later toggled off.
publicRouter.get("/demo/:publicId/branding", publicRateLimit, validate({ params: demoPublicIdParam }), asyncHandler(demoController.publicBranding));
publicRouter.post("/demo/:publicId/session", loginRateLimit, validate({ params: demoPublicIdParam, body: demoExchangeSessionBody }), asyncHandler(demoController.exchangeSession));
