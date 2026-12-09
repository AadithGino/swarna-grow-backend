import { z } from "zod";
import * as E from "../constants/enums.js";
import { passwordPolicySchema, platformAppConfigBody, positivePaise } from "./common.validators.js";
import {
  platformDigitalMetalsTaxApproveBody,
  platformDigitalMetalsTermsBody,
} from "./digital-metals.validators.js";
import { platformLegalPagesBody } from "./legal-pages.validators.js";

const enumSchema = (enumeration) => z.enum(Object.values(enumeration));
const id = z.string().trim().min(4).max(80);
const tenantIdParam = z.object({ tenantId: id });
const tenantBranchParams = z.object({ tenantId: id, branchId: id });
const planIdParam = z.object({ planId: id });
const invoiceIdParam = z.object({ invoiceId: id });

const webhookRetryParam = z.object({ id: id });

export const platformTenantListQuery = z.object({
  q: z.string().trim().max(100).optional(),
  status: z.string().trim().max(32).optional(),
  tier: z.string().trim().max(32).optional(),
  setupPending: z.enum(["true", "false"]).optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
}).strict();

const planLimitValue = z.number().int().positive().nullable();

export const platformCreatePlanBody = z.object({
  code: z.string().trim().min(2).max(32).optional(),
  name: z.string().trim().min(2).max(120),
  displayName: z.string().trim().min(2).max(120).optional(),
  tier: enumSchema(E.PlanTier),
  monthlyPricePaise: positivePaise,
  yearlyPricePaise: positivePaise.optional(),
  annualPricePaise: positivePaise.optional(),
  trialDays: z.number().int().min(0).max(365).optional(),
  highlighted: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(999).optional(),
  supportedBillingCycles: z
    .array(enumSchema(E.BillingCycle))
    .min(1)
    .optional()
    .refine((arr) => !arr || new Set(arr).size === arr.length, {
      message: "supportedBillingCycles must not contain duplicates",
    }),
  limits: z
    .object({
      activeCustomers: planLimitValue.optional(),
      branches: planLimitValue.optional(),
      staffSeats: planLimitValue.optional(),
      staff: planLimitValue.optional(),
      schemePlans: planLimitValue.optional(),
      whatsappMessagesPerMonth: planLimitValue.optional(),
      whatsappMessages: planLimitValue.optional(),
    })
    .strict()
    .optional(),
  features: z.record(z.string(), z.boolean()).optional(),
  displayFeatures: z
    .array(z.object({ label: z.string().trim().min(1), value: z.string().trim().min(1) }))
    .optional(),
}).strict();

export const platformUpdatePlanBody = platformCreatePlanBody.partial().extend({
  expectedVersion: z.number().int().min(0),
}).strict();
export const platformDeprecatePlanBody = z.object({ reason: z.string().trim().min(3).max(500).optional() }).strict();

export const platformCreateTenantBody = z.object({
  name: z.string().trim().min(2).max(160),
  code: z.string().trim().min(2).max(32),
  mobile: z.string().trim().min(10).max(16),
  email: z.string().email(),
  city: z.string().trim().min(2).max(80),
  subscriptionPlanId: id,
  billingCycle: enumSchema(E.BillingCycle).optional(),
}).strict();

export const platformUpdateTenantBody = z.object({
  expectedVersion: z.number().int().min(0),
  name: z.string().trim().min(2).max(160).optional(),
  mobile: z.string().trim().min(10).max(16).optional(),
  email: z.string().email().optional(),
  address: z.object({
    line1: z.string().trim().max(200).optional(),
    city: z.string().trim().max(80).optional(),
    state: z.string().trim().max(80).optional(),
    pincode: z.string().trim().max(12).optional(),
  }).strict().optional(),
}).strict();

export const platformOwnerCredentialsBody = z.object({
  password: passwordPolicySchema,
}).strict();

export const platformTenantActionBody = z.object({
  reason: z.string().trim().min(3).max(500).optional(),
  note: z.string().trim().max(500).optional(),
}).strict();

export const platformDigitalMetalsPauseBody = z.object({
  pause: z.boolean(),
  reason: z.string().trim().min(3).max(500).optional(),
}).strict();

export const platformPlayStoreReviewOtpBody = z.object({
  enabled: z.boolean(),
}).strict();

/** Custom Gold Lease module switch (per tenant). */
export const platformGoldLeaseBody = z.object({ enabled: z.boolean() }).strict();

export const platformProductModulesBody = z
  .object({
    schemes: z.boolean().optional(),
    ecommerce: z.boolean().optional(),
    ecommercePayments: z.boolean().optional(),
    digitalMetals: z.boolean().optional(),
    enableAll: z.boolean().optional(),
  })
  .strict()
  .refine(
    (body) =>
      body.enableAll === true
      || body.schemes !== undefined
      || body.ecommerce !== undefined
      || body.ecommercePayments !== undefined
      || body.digitalMetals !== undefined,
    { message: "Set at least one module or enableAll." },
  );

export const platformPhonePeIntegrationBody = z.object({
  clientId: z.string().trim().min(4).max(120),
  clientSecret: z.string().trim().min(8).max(512).optional(),
  clientVersion: z.coerce.number().int().min(1).max(99).optional(),
  webhookUsername: z.string().trim().min(2).max(120).optional(),
  webhookPassword: z.string().trim().min(4).max(512).optional(),
  environment: z.enum(["SANDBOX", "PRODUCTION"]).optional(),
}).strict();

/** Branch PhonePe merchant. Secrets are write-only; omit them to keep the stored values. */
export const platformBranchPhonePeIntegrationBody = z.object({
  clientId: z.string().trim().min(4).max(120),
  clientSecret: z.string().trim().min(8).max(512).optional(),
  clientVersion: z.coerce.number().int().min(1).max(99).optional(),
  webhookUsername: z.string().trim().min(2).max(120).optional(),
  webhookPassword: z.string().trim().min(4).max(512).optional(),
  environment: z.enum(["SANDBOX", "PRODUCTION"]).optional(),
}).strict();

export const platformBranchPhonePeStatusBody = z.object({ active: z.boolean() }).strict();

export const platformFcmIntegrationBody = z.object({
  projectId: z.string().trim().min(4).max(120),
  clientEmail: z.string().email(),
  privateKey: z.string().trim().min(32).max(8192).optional(),
}).strict();

export const platformMessageCentralIntegrationBody = z
  .object({
    customerId: z.string().trim().min(2).max(120),
    key: z.string().trim().min(8).max(2048).optional(),
    authToken: z.string().trim().min(8).max(4096).optional(),
    email: z.string().email().optional(),
    countryCode: z.literal("91").optional(),
    flowType: z.enum(["SMS", "WHATSAPP"]).optional(),
    otpLength: z.coerce.number().int().min(4).max(8).optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    if (!body.authToken?.trim() && !body.key?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Either auth token or password key is required.",
        path: ["key"],
      });
    }
    if (!body.authToken?.trim() && !body.email?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Account email is required when using a password key.",
        path: ["email"],
      });
    }
  });

export const platformMessageCentralVerifyBody = z.object({
  testMobile: z.string().trim().min(10).max(16).optional(),
}).strict();

export const platformTenantTemplateBody = z.object({
  body: z.string().trim().min(1).max(2000),
  enabled: z.boolean().optional(),
}).strict();

export const platformTemplateTestBody = z.object({
  mobile: z.string().trim().min(10).max(16),
}).strict();

export const platformSubscriptionChangeBody = z.object({
  subscriptionPlanId: id,
  billingCycle: enumSchema(E.BillingCycle).optional(),
  effectiveAt: z.string().datetime().optional(),
}).strict();

export const platformSubscriptionLimitsBody = z.object({
  expectedVersion: z.number().int().min(0),
  activeCustomers: z.number().int().positive().optional(),
  branches: z.number().int().positive().optional(),
  staff: z.number().int().positive().optional(),
  schemePlans: z.number().int().positive().optional(),
  whatsappMessages: z.number().int().positive().optional(),
}).strict();

export const platformSubscriptionExtendBody = z.object({
  days: z.number().int().min(1).max(365),
  type: enumSchema(E.SubscriptionExtensionType).optional(),
}).strict();

export const platformSubscriptionCancelBody = z.object({
  reason: z.string().trim().min(3).max(500),
  effectiveAt: z.string().datetime().optional(),
}).strict();

export const platformInvoiceCreateBody = z.object({
  amountPaise: positivePaise,
  description: z.string().trim().min(3).max(500),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
}).strict();

export const platformMarkInvoicePaidBody = z.object({
  paidAt: z.string().datetime().optional(),
  reference: z.string().trim().max(120).optional(),
}).strict();

export const platformFlagsBody = z.object({
  flags: z.record(z.string(), z.boolean()),
}).strict();

export const platformCustomBrandingBody = z.object({ enabled: z.boolean() }).strict();

export const platformWebhookRetryBody = z.object({}).strict();

export const platformLogoutBody = z.object({}).strict();

export const platformRouteValidators = {
  "POST /auth/logout": { body: platformLogoutBody },
  "POST /subscription-plans": { body: platformCreatePlanBody },
  "PATCH /subscription-plans/:planId": { params: planIdParam, body: platformUpdatePlanBody },
  "POST /subscription-plans/:planId/deprecate": { params: planIdParam, body: platformDeprecatePlanBody },
  "POST /tenants": { body: platformCreateTenantBody },
  "PATCH /tenants/:tenantId": { params: tenantIdParam, body: platformUpdateTenantBody },
  "POST /tenants/:tenantId/owner-credentials": { params: tenantIdParam, body: platformOwnerCredentialsBody },
  "POST /tenants/:tenantId/go-live": { params: tenantIdParam, body: platformTenantActionBody },
  "POST /tenants/:tenantId/suspend": { params: tenantIdParam, body: platformTenantActionBody },
  "POST /tenants/:tenantId/reactivate": { params: tenantIdParam, body: platformTenantActionBody },
  "PUT /tenants/:tenantId/integrations/payment-gateway": { params: tenantIdParam, body: platformPhonePeIntegrationBody },
  "POST /tenants/:tenantId/integrations/payment-gateway/verify": { params: tenantIdParam, body: z.object({}).strict() },
  "PUT /tenants/:tenantId/integrations/payment-gateway/branches/:branchId": { params: tenantBranchParams, body: platformBranchPhonePeIntegrationBody },
  "POST /tenants/:tenantId/integrations/payment-gateway/branches/:branchId/verify": { params: tenantBranchParams, body: z.object({}).strict() },
  "PATCH /tenants/:tenantId/integrations/payment-gateway/branches/:branchId": { params: tenantBranchParams, body: platformBranchPhonePeStatusBody },
  "PUT /tenants/:tenantId/integrations/fcm": { params: tenantIdParam, body: platformFcmIntegrationBody },
  "PUT /tenants/:tenantId/integrations/message-central": { params: tenantIdParam, body: platformMessageCentralIntegrationBody },
  "POST /tenants/:tenantId/integrations/message-central/verify": { params: tenantIdParam, body: platformMessageCentralVerifyBody },
  "POST /tenants/:tenantId/subscription/change-plan": { params: tenantIdParam, body: platformSubscriptionChangeBody },
  "PATCH /tenants/:tenantId/subscription/limits": { params: tenantIdParam, body: platformSubscriptionLimitsBody },
  "POST /tenants/:tenantId/subscription/extend": { params: tenantIdParam, body: platformSubscriptionExtendBody },
  "POST /tenants/:tenantId/subscription/cancel": { params: tenantIdParam, body: platformSubscriptionCancelBody },
  "POST /tenants/:tenantId/digital-metals/pause": { params: tenantIdParam, body: platformDigitalMetalsPauseBody },
  "POST /tenants/:tenantId/playstore-review-otp": { params: tenantIdParam, body: platformPlayStoreReviewOtpBody },
  "POST /tenants/:tenantId/product-modules": { params: tenantIdParam, body: platformProductModulesBody },
  "POST /tenants/:tenantId/gold-lease": { params: tenantIdParam, body: platformGoldLeaseBody },
  "POST /tenants/:tenantId/digital-metals/tax-profile/approve": {
    params: tenantIdParam,
    body: platformDigitalMetalsTaxApproveBody,
  },
  "POST /tenants/:tenantId/digital-metals/terms/publish": {
    params: tenantIdParam,
    body: platformDigitalMetalsTermsBody,
  },
  "POST /tenants/:tenantId/invoices": { params: tenantIdParam, body: platformInvoiceCreateBody },
  "POST /invoices/:invoiceId/mark-paid": { params: invoiceIdParam, body: platformMarkInvoicePaidBody },
  "PUT /tenants/:tenantId/flags": { params: tenantIdParam, body: platformFlagsBody },
  "PUT /tenants/:tenantId/custom-branding": { params: tenantIdParam, body: platformCustomBrandingBody },
  "PUT /tenants/:tenantId/legal-pages": { params: tenantIdParam, body: platformLegalPagesBody },
  "POST /webhook-failures/:id/retry": { params: webhookRetryParam, body: platformWebhookRetryBody },
  "PUT /app-config": { body: platformAppConfigBody },
};
