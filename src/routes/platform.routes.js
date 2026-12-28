import { Router } from "express";
import * as auth from "../controllers/auth.controller.js";
import * as controller from "../controllers/platform.controller.js";
import * as usageReports from "../controllers/usage-reports.controller.js";
import { asyncHandler } from "../lib/async-handler.js";
import { authenticate, requireSubject } from "../middlewares/auth.middleware.js";
import { idempotent } from "../middlewares/idempotency.middleware.js";
import { WebhookEvent } from "../models/index.js";
import { sendSuccess } from "../lib/response.js";
import { validate } from "../middlewares/validation.middleware.js";
import { platformAppConfigBody, platformLoginBody, uploadBody } from "../validators/common.validators.js";
import {
  platformDigitalMetalsTaxApproveBody,
  platformDigitalMetalsTermsBody,
} from "../validators/digital-metals.validators.js";
import { platformCreatePlanBody, platformCreateTenantBody, platformDeprecatePlanBody, platformDigitalMetalsPauseBody, platformFcmIntegrationBody, platformFlagsBody,
  platformCustomBrandingBody, platformGoldLeaseBody, platformInvoiceCreateBody, platformMarkInvoicePaidBody, platformLogoutBody, platformOwnerCredentialsBody, platformPhonePeIntegrationBody, platformBranchPhonePeIntegrationBody, platformBranchPhonePeStatusBody, platformPlayStoreReviewOtpBody, platformProductModulesBody, platformSubscriptionCancelBody, platformSubscriptionChangeBody, platformSubscriptionExtendBody, platformSubscriptionLimitsBody, platformTenantActionBody, platformTenantListQuery, platformUpdatePlanBody, platformUpdateTenantBody, platformWebhookRetryBody, platformMessageCentralIntegrationBody, platformMessageCentralVerifyBody } from "../validators/platform.validators.js";
import { platformLegalPagesBody } from "../validators/legal-pages.validators.js";
import { loginRateLimit } from "../middlewares/security.middleware.js";
import { z } from "zod";
import * as demoController from "../controllers/demo.controller.js";
import * as landingDemoController from "../controllers/landing-demo-request.controller.js";
import {
  demoCreateInstanceBody,
  demoInstanceIdParam as demoInstanceIdParamSchema,
  demoListInstancesQuery,
  demoPublishVersionBody,
  demoRegisterTemplateBody,
  demoTemplateIdParam as demoTemplateIdParamSchema,
  demoUpdateInstanceBody,
} from "../validators/demo.validators.js";
import {
  landingDemoListQuery,
  landingDemoPatchBody,
  landingDemoRequestIdParam as landingDemoRequestIdParamSchema,
} from "../validators/landing-demo.validators.js";

const tenantIdParam = validate({ params: z.object({ tenantId: z.string().min(4).max(80) }) });
const planIdParam = validate({ params: z.object({ planId: z.string().min(4).max(80) }) });
const invoiceIdParam = validate({ params: z.object({ invoiceId: z.string().min(4).max(80) }) });

const webhookRetryParams = validate({ params: z.object({ id: z.string().min(4).max(80) }) });
const demoTemplateIdParam = validate({ params: demoTemplateIdParamSchema });
const demoInstanceIdParam = validate({ params: demoInstanceIdParamSchema });
const landingDemoRequestIdParam = validate({ params: landingDemoRequestIdParamSchema });

export const platformRouter = Router();
platformRouter.post("/auth/login", loginRateLimit, validate({ body: platformLoginBody }), asyncHandler(auth.login(true)));
platformRouter.post("/auth/refresh", asyncHandler(auth.refresh));
platformRouter.use(authenticate, requireSubject("PLATFORM_USER"));
platformRouter.post("/auth/logout", validate({ body: platformLogoutBody }), asyncHandler(auth.logout));
platformRouter.get("/subscription-plans", asyncHandler(controller.plans));
platformRouter.post("/subscription-plans", validate({ body: platformCreatePlanBody }), idempotent, asyncHandler(controller.createPlan));
platformRouter.get("/subscription-plans/:planId", planIdParam, asyncHandler(controller.getPlan));
platformRouter.patch("/subscription-plans/:planId", planIdParam, validate({ body: platformUpdatePlanBody }), idempotent, asyncHandler(controller.updatePlan));
platformRouter.post("/subscription-plans/:planId/deprecate", planIdParam, validate({ body: platformDeprecatePlanBody }), idempotent, asyncHandler(controller.deprecatePlan));
platformRouter.get("/tenants", validate({ query: platformTenantListQuery }), asyncHandler(controller.tenants));
platformRouter.post("/tenants", validate({ body: platformCreateTenantBody }), idempotent, asyncHandler(controller.createTenant));
platformRouter.get("/tenants/:tenantId", tenantIdParam, asyncHandler(controller.tenant));
platformRouter.patch("/tenants/:tenantId", tenantIdParam, validate({ body: platformUpdateTenantBody }), idempotent, asyncHandler(controller.updateTenant));
platformRouter.get("/tenants/:tenantId/usage", tenantIdParam, asyncHandler(controller.tenantUsage));
// Online payments and OTP usage: across all jewellers, and per jeweller.
platformRouter.get("/reports/online-payments", validate({ query: usageReports.rangeQuery }), asyncHandler(usageReports.platformOnlinePaymentsOverview));
platformRouter.get("/reports/otp-usage", validate({ query: usageReports.rangeQuery }), asyncHandler(usageReports.platformOtpOverview));
platformRouter.get("/tenants/:tenantId/online-payments", tenantIdParam, validate({ query: usageReports.rangeQuery }), asyncHandler(usageReports.platformTenantOnlinePayments));
platformRouter.get("/tenants/:tenantId/otp-usage", tenantIdParam, validate({ query: usageReports.rangeQuery }), asyncHandler(usageReports.platformTenantOtpUsage));
platformRouter.get("/tenants/:tenantId/otp-usage/events", tenantIdParam, validate({ query: usageReports.otpEventsQuery }), asyncHandler(usageReports.platformTenantOtpEvents));
platformRouter.post("/tenants/:tenantId/owner-credentials", tenantIdParam, validate({ body: platformOwnerCredentialsBody }), idempotent, asyncHandler(controller.ownerCredentials));
platformRouter.post("/tenants/:tenantId/go-live", tenantIdParam, validate({ body: platformTenantActionBody }), idempotent, asyncHandler(controller.tenantAction("go-live")));
platformRouter.post("/tenants/:tenantId/suspend", tenantIdParam, validate({ body: platformTenantActionBody }), idempotent, asyncHandler(controller.tenantAction("suspend")));
platformRouter.post("/tenants/:tenantId/reactivate", tenantIdParam, validate({ body: platformTenantActionBody }), idempotent, asyncHandler(controller.tenantAction("reactivate")));
platformRouter.put("/tenants/:tenantId/integrations/payment-gateway", tenantIdParam, validate({ body: platformPhonePeIntegrationBody }), idempotent, asyncHandler(controller.integration("phonepe")));
platformRouter.post("/tenants/:tenantId/integrations/payment-gateway/verify", tenantIdParam, validate({ body: z.object({}).strict() }), idempotent, asyncHandler(controller.verifyIntegration("phonepe")));
const tenantBranchParams = validate({ params: z.object({ tenantId: z.string().min(4).max(80), branchId: z.string().min(4).max(80) }) });
platformRouter.put("/tenants/:tenantId/integrations/payment-gateway/branches/:branchId", tenantBranchParams, validate({ body: platformBranchPhonePeIntegrationBody }), idempotent, asyncHandler(controller.saveBranchPaymentAccount));
platformRouter.post("/tenants/:tenantId/integrations/payment-gateway/branches/:branchId/verify", tenantBranchParams, validate({ body: z.object({}).strict() }), idempotent, asyncHandler(controller.verifyBranchPaymentAccount));
platformRouter.patch("/tenants/:tenantId/integrations/payment-gateway/branches/:branchId", tenantBranchParams, validate({ body: platformBranchPhonePeStatusBody }), idempotent, asyncHandler(controller.setBranchPaymentAccountActive));
platformRouter.put("/tenants/:tenantId/integrations/fcm", tenantIdParam, validate({ body: platformFcmIntegrationBody }), idempotent, asyncHandler(controller.integration("fcm")));
platformRouter.put("/tenants/:tenantId/integrations/message-central", tenantIdParam, validate({ body: platformMessageCentralIntegrationBody }), idempotent, asyncHandler(controller.integration("messageCentral")));
platformRouter.post("/tenants/:tenantId/integrations/message-central/verify", tenantIdParam, validate({ body: platformMessageCentralVerifyBody }), idempotent, asyncHandler(controller.verifyIntegration("messageCentral")));
platformRouter.post("/tenants/:tenantId/subscription/change-plan", tenantIdParam, validate({ body: platformSubscriptionChangeBody }), idempotent, asyncHandler(controller.subscriptionAction("change-plan")));
platformRouter.patch("/tenants/:tenantId/subscription/limits", tenantIdParam, validate({ body: platformSubscriptionLimitsBody }), idempotent, asyncHandler(controller.subscriptionAction("limits")));
platformRouter.post("/tenants/:tenantId/subscription/extend", tenantIdParam, validate({ body: platformSubscriptionExtendBody }), idempotent, asyncHandler(controller.subscriptionAction("extend")));
platformRouter.post("/tenants/:tenantId/subscription/cancel", tenantIdParam, validate({ body: platformSubscriptionCancelBody }), idempotent, asyncHandler(controller.subscriptionAction("cancel")));
platformRouter.get(
  "/tenants/:tenantId/digital-metals",
  tenantIdParam,
  asyncHandler(controller.digitalMetalsStatus),
);
platformRouter.post(
  "/tenants/:tenantId/digital-metals/pause",
  tenantIdParam,
  validate({ body: platformDigitalMetalsPauseBody }),
  idempotent,
  asyncHandler(controller.digitalMetalsPause),
);
platformRouter.post(
  "/tenants/:tenantId/playstore-review-otp",
  tenantIdParam,
  validate({ body: platformPlayStoreReviewOtpBody }),
  idempotent,
  asyncHandler(controller.playStoreReviewOtp),
);
platformRouter.post(
  "/tenants/:tenantId/gold-lease",
  tenantIdParam,
  validate({ body: platformGoldLeaseBody }),
  idempotent,
  asyncHandler(controller.goldLeaseModule),
);
platformRouter.post(
  "/tenants/:tenantId/product-modules",
  tenantIdParam,
  validate({ body: platformProductModulesBody }),
  idempotent,
  asyncHandler(controller.productModules),
);
platformRouter.post(
  "/tenants/:tenantId/digital-metals/tax-profile/approve",
  tenantIdParam,
  validate({ body: platformDigitalMetalsTaxApproveBody }),
  idempotent,
  asyncHandler(controller.digitalMetalsTaxApprove),
);
platformRouter.post(
  "/tenants/:tenantId/digital-metals/terms/publish",
  tenantIdParam,
  validate({ body: platformDigitalMetalsTermsBody }),
  idempotent,
  asyncHandler(controller.digitalMetalsTermsPublish),
);
platformRouter.post("/tenants/:tenantId/invoices", tenantIdParam, validate({ body: platformInvoiceCreateBody }), idempotent, asyncHandler(controller.invoice));
platformRouter.get("/tenants/:tenantId/invoices", tenantIdParam, asyncHandler(controller.invoices));
platformRouter.post("/invoices/:invoiceId/mark-paid", invoiceIdParam, validate({ body: platformMarkInvoicePaidBody }), idempotent, asyncHandler(controller.markInvoicePaid));
platformRouter.get("/tenants/:tenantId/flags", tenantIdParam, asyncHandler(controller.flags(false)));
platformRouter.put("/tenants/:tenantId/flags", tenantIdParam, validate({ body: platformFlagsBody }), idempotent, asyncHandler(controller.flags(true)));
// Admin panel white-labelling (shop logo, colours, name instead of Swarna Grow).
platformRouter.put("/tenants/:tenantId/custom-branding", tenantIdParam, validate({ body: platformCustomBrandingBody }), idempotent, asyncHandler(controller.customBranding));
// Public Terms & Privacy pages: template by default, or the jeweller's own HTML.
platformRouter.get("/tenants/:tenantId/legal-pages", tenantIdParam, asyncHandler(controller.legalPages(false)));
platformRouter.put("/tenants/:tenantId/legal-pages", tenantIdParam, validate({ body: platformLegalPagesBody }), idempotent, asyncHandler(controller.legalPages(true)));
platformRouter.get("/app-config", asyncHandler(controller.appConfig(false)));
platformRouter.put("/app-config", idempotent, validate({ body: platformAppConfigBody }), asyncHandler(controller.appConfig(true)));
platformRouter.get("/digital-metals/hedge-health", asyncHandler(controller.digitalMetalsHedgeHealth));
platformRouter.get(
  "/digital-metals/operations/summary",
  asyncHandler(controller.digitalMetalsOperationsSummary),
);
platformRouter.get("/dashboard/summary", asyncHandler(controller.summary));
platformRouter.get("/dashboard/charts/:chartKey", asyncHandler(controller.chart));
platformRouter.get("/audit-logs", asyncHandler(controller.auditLogs));
platformRouter.get("/webhook-failures", asyncHandler(controller.webhookFailures));
platformRouter.post("/webhook-failures/:id/retry", webhookRetryParams, validate({ body: platformWebhookRetryBody }), idempotent, asyncHandler(async (req, res) => {
  const row = await WebhookEvent.findByIdAndUpdate(req.params.id, { $set: { status: "QUEUED", error: null } }, { new: true });
  return sendSuccess(res, { id: row?._id, queued: Boolean(row) }, {}, 202);
}));
platformRouter.get("/error-logs", asyncHandler(controller.errorLogs));
platformRouter.get("/server-status", asyncHandler(controller.serverStatus));

// --- Demo Builder (plan sections 8.1-8.4) ---
platformRouter.post("/demo/templates", validate({ body: demoRegisterTemplateBody }), idempotent, asyncHandler(demoController.registerTemplate));
platformRouter.get("/demo/templates", asyncHandler(demoController.listTemplates));
platformRouter.get("/demo/templates/:templateId", demoTemplateIdParam, asyncHandler(demoController.getTemplate));
platformRouter.get("/demo/templates/:templateId/versions", demoTemplateIdParam, asyncHandler(demoController.listTemplateVersions));
platformRouter.post("/demo/templates/:templateId/publish", demoTemplateIdParam, validate({ body: demoPublishVersionBody }), idempotent, asyncHandler(demoController.publishTemplateVersion));
platformRouter.post("/demo/instances", validate({ body: demoCreateInstanceBody }), idempotent, asyncHandler(demoController.createDemo));
platformRouter.get("/demo/instances", validate({ query: demoListInstancesQuery }), asyncHandler(demoController.listDemos));
platformRouter.get("/demo/instances/:instanceId", demoInstanceIdParam, asyncHandler(demoController.getDemo));
platformRouter.patch("/demo/instances/:instanceId", demoInstanceIdParam, validate({ body: demoUpdateInstanceBody }), idempotent, asyncHandler(demoController.updateDemo));
platformRouter.post("/demo/instances/:instanceId/rotate-link", demoInstanceIdParam, idempotent, asyncHandler(demoController.rotateLink));
platformRouter.get("/demo/instances/:instanceId/link", demoInstanceIdParam, asyncHandler(demoController.copyLink));
platformRouter.post("/demo/instances/:instanceId/disable", demoInstanceIdParam, idempotent, asyncHandler(demoController.disableDemo));
platformRouter.post("/demo/instances/:instanceId/reactivate", demoInstanceIdParam, idempotent, asyncHandler(demoController.reactivateDemo));
platformRouter.post(
  "/demo/uploads/presign",
  validate({ body: uploadBody }),
  idempotent,
  asyncHandler(demoController.presignDemoLogo),
);
platformRouter.put(
  "/demo/uploads/:uploadId/content",
  validate({ params: z.object({ uploadId: z.string().min(4).max(80) }) }),
  asyncHandler(demoController.putDemoLogoContent),
);
platformRouter.post(
  "/demo/uploads/:uploadId/complete",
  validate({ params: z.object({ uploadId: z.string().min(4).max(80) }) }),
  idempotent,
  asyncHandler(demoController.completeDemoLogo),
);
platformRouter.get(
  "/landing-demo-requests",
  validate({ query: landingDemoListQuery }),
  asyncHandler(landingDemoController.listForPlatform),
);
platformRouter.get(
  "/landing-demo-requests/:requestId",
  landingDemoRequestIdParam,
  asyncHandler(landingDemoController.getForPlatform),
);
platformRouter.patch(
  "/landing-demo-requests/:requestId",
  landingDemoRequestIdParam,
  validate({ body: landingDemoPatchBody }),
  idempotent,
  asyncHandler(landingDemoController.patchForPlatform),
);
platformRouter.get(
  "/landing-demo-requests/:requestId/share-link",
  landingDemoRequestIdParam,
  asyncHandler(landingDemoController.shareLinkForPlatform),
);
platformRouter.post(
  "/landing-demo-requests/:requestId/retry-provision",
  landingDemoRequestIdParam,
  idempotent,
  asyncHandler(landingDemoController.retryProvisionForPlatform),
);
