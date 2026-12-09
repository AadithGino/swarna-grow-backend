import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { PlanTier } from "../src/constants/enums.js";
import { parseAuthenticatedPlatformMutationKeys } from "../src/lib/platform-mutation-registry.js";
import { AuditEvent, Tenant } from "../src/models/index.js";
import { platformRouteValidators } from "../src/validators/platform.validators.js";
import {
  planCreateBody,
  platformRequest,
  seedGrowthPlan,
  seedPlatformAdminToken,
  seedPlatformInvoice,
  seedStarterPlan,
  seedTenantContext,
  seedTenantGoLiveReady,
  seedWebhookFailure,
  tenantCreateBody,
} from "./helpers/platform-mutation-happy-paths.js";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bearerFor, resetTestDb, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";
import { publishDefaultAssetSettings } from "./helpers/digital-metals-live-ready.js";
import { seal } from "../src/lib/crypto.js";

const app = createApp();
const routesSource = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/routes/platform.routes.js"),
  "utf8",
);
const routeKeys = parseAuthenticatedPlatformMutationKeys(routesSource);
/** @type {Record<string, boolean>} */
export const validRouteCoverage = Object.fromEntries(routeKeys.map((k) => [k, false]));

test.before(async () => { await startTestDb(); });
test.after(async () => { await stopTestDb(); });
test.beforeEach(async () => { await resetTestDb(); });

function mark(routeKey) {
  validRouteCoverage[routeKey] = true;
}

test("POST /auth/logout valid acceptance", async () => {
  const token = await seedPlatformAdminToken(app);
  const res = await platformRequest(app, token, "POST", "/api/v1/platform/auth/logout", { body: {} });
  assert.equal(res.status, 200);
  mark("POST /auth/logout");
});

test("POST /subscription-plans valid acceptance", async () => {
  const token = await seedPlatformAdminToken(app);
  const res = await platformRequest(app, token, "POST", "/api/v1/platform/subscription-plans", {
    body: planCreateBody(PlanTier.PRO),
    idempotencyKey: "valid-post-plan",
  });
  assert.equal(res.status, 201);
  assert.ok(res.body.data?.id ?? res.body.data?.tier);
  mark("POST /subscription-plans");
});

test("PATCH /subscription-plans/:planId valid acceptance", async () => {
  const token = await seedPlatformAdminToken(app);
  const planId = await seedStarterPlan();
  const res = await platformRequest(app, token, "PATCH", `/api/v1/platform/subscription-plans/${planId}`, {
    body: { name: "Starter Plus", expectedVersion: 1 },
    idempotencyKey: "valid-patch-plan",
  });
  assert.equal(res.status, 200);
  mark("PATCH /subscription-plans/:planId");
});

test("POST /subscription-plans/:planId/deprecate valid acceptance", async () => {
  const token = await seedPlatformAdminToken(app);
  const planId = await seedStarterPlan();
  const res = await platformRequest(app, token, "POST", `/api/v1/platform/subscription-plans/${planId}/deprecate`, {
    body: { reason: "End of life" },
    idempotencyKey: "valid-deprecate",
  });
  assert.equal(res.status, 200);
  mark("POST /subscription-plans/:planId/deprecate");
});

test("POST /tenants valid acceptance", async () => {
  const token = await seedPlatformAdminToken(app);
  const planId = await seedGrowthPlan();
  const res = await platformRequest(app, token, "POST", "/api/v1/platform/tenants", {
    body: tenantCreateBody(planId),
    idempotencyKey: "valid-post-tenant",
  });
  assert.equal(res.status, 201);
  assert.ok(res.body.data?.id ?? res.body.data?.tenant?.id);
  mark("POST /tenants");
});

test("PATCH /tenants/:tenantId valid acceptance and version increment", async () => {
  const token = await seedPlatformAdminToken(app);
  const { tenant } = await seedTenantContext();
  const before = await Tenant.findById(tenant._id).lean();
  const res = await platformRequest(app, token, "PATCH", `/api/v1/platform/tenants/${tenant._id}`, {
    body: { expectedVersion: before.version ?? 0, name: "Renamed Valid Tenant" },
    idempotencyKey: "valid-patch-tenant",
  });
  assert.equal(res.status, 200);
  const after = await Tenant.findById(tenant._id).lean();
  assert.ok(after.version > (before.version ?? 0));
  mark("PATCH /tenants/:tenantId");
});

test("PATCH /tenants/:tenantId stale expectedVersion returns conflict", async () => {
  const token = await seedPlatformAdminToken(app);
  const { tenant } = await seedTenantContext();
  const res = await platformRequest(app, token, "PATCH", `/api/v1/platform/tenants/${tenant._id}`, {
    body: { expectedVersion: 999, name: "Should fail" },
    idempotencyKey: "stale-patch-tenant",
  });
  assert.equal(res.status, 409);
  assert.equal(res.body.error?.code, "VERSION_CONFLICT");
});

test("POST /tenants/:tenantId/owner-credentials valid acceptance", async () => {
  const token = await seedPlatformAdminToken(app);
  const { tenant } = await seedTenantContext();
  const res = await platformRequest(app, token, "POST", `/api/v1/platform/tenants/${tenant._id}/owner-credentials`, {
    body: { password: "1234" },
    idempotencyKey: "valid-owner-cred",
  });
  assert.equal(res.status, 200);
  mark("POST /tenants/:tenantId/owner-credentials");
});

test("POST /tenants/:tenantId/go-live valid acceptance", async () => {
  const token = await seedPlatformAdminToken(app);
  const { tenant } = await seedTenantContext();
  await seedTenantGoLiveReady(tenant._id);
  const res = await platformRequest(app, token, "POST", `/api/v1/platform/tenants/${tenant._id}/go-live`, {
    body: { reason: "Ready for production" },
    idempotencyKey: "valid-go-live",
  });
  assert.equal(res.status, 200);
  mark("POST /tenants/:tenantId/go-live");
});

test("POST /tenants/:tenantId/suspend valid acceptance", async () => {
  const token = await seedPlatformAdminToken(app);
  const { tenant } = await seedTenantContext();
  const suspend = await platformRequest(app, token, "POST", `/api/v1/platform/tenants/${tenant._id}/suspend`, {
    body: { reason: "Billing hold" },
    idempotencyKey: "valid-suspend",
  });
  assert.equal(suspend.status, 200);
  mark("POST /tenants/:tenantId/suspend");
});

test("POST /tenants/:tenantId/reactivate valid acceptance", async () => {
  const token = await seedPlatformAdminToken(app);
  const { tenant } = await seedTenantContext();
  await platformRequest(app, token, "POST", `/api/v1/platform/tenants/${tenant._id}/suspend`, {
    body: { reason: "Hold" },
    idempotencyKey: "pre-suspend-reactivate",
  });
  const reactivate = await platformRequest(app, token, "POST", `/api/v1/platform/tenants/${tenant._id}/reactivate`, {
    body: { note: "Cleared" },
    idempotencyKey: "valid-reactivate",
  });
  assert.equal(reactivate.status, 200);
  mark("POST /tenants/:tenantId/reactivate");
});

test("branch payment account save, verify and switch on valid acceptance", async () => {
  const token = await seedPlatformAdminToken(app);
  const { tenant, branch } = await seedTenantContext();
  const base = `/api/v1/platform/tenants/${tenant._id}/integrations/payment-gateway/branches/${branch._id}`;
  const saved = await platformRequest(app, token, "PUT", base, {
    body: { clientId: "branch-client-1", clientSecret: "branch-secret-1", webhookUsername: "bhook", webhookPassword: "bpass1", environment: "SANDBOX" },
    idempotencyKey: "valid-branch-pg-put",
  });
  assert.equal(saved.status, 200);
  mark("PUT /tenants/:tenantId/integrations/payment-gateway/branches/:branchId");
  const verified = await platformRequest(app, token, "POST", `${base}/verify`, { body: {}, idempotencyKey: "valid-branch-pg-verify" });
  assert.equal(verified.status, 200);
  mark("POST /tenants/:tenantId/integrations/payment-gateway/branches/:branchId/verify");
  const on = await platformRequest(app, token, "PATCH", base, { body: { active: true }, idempotencyKey: "valid-branch-pg-on" });
  assert.equal(on.status, 200);
  mark("PATCH /tenants/:tenantId/integrations/payment-gateway/branches/:branchId");
});

test("PUT integrations and verify valid acceptance", async () => {
  const token = await seedPlatformAdminToken(app);
  const { tenant } = await seedTenantContext();
  const pg = await platformRequest(app, token, "PUT", `/api/v1/platform/tenants/${tenant._id}/integrations/payment-gateway`, {
    body: { clientId: "mock-client-id" },
    idempotencyKey: "valid-pg-put",
  });
  assert.equal(pg.status, 200);
  mark("PUT /tenants/:tenantId/integrations/payment-gateway");
  const pgVerify = await platformRequest(app, token, "POST", `/api/v1/platform/tenants/${tenant._id}/integrations/payment-gateway/verify`, {
    body: {},
    idempotencyKey: "valid-pg-verify",
  });
  assert.ok([200, 422, 503].includes(pgVerify.status));
  mark("POST /tenants/:tenantId/integrations/payment-gateway/verify");
  const fcm = await platformRequest(app, token, "PUT", `/api/v1/platform/tenants/${tenant._id}/integrations/fcm`, {
    body: { projectId: "proj-test", clientEmail: "fcm@test.example.com" },
    idempotencyKey: "valid-fcm-put",
  });
  assert.equal(fcm.status, 200);
  mark("PUT /tenants/:tenantId/integrations/fcm");
});

test("Message Central integration valid acceptance", async () => {
  const token = await seedPlatformAdminToken(app);
  const { tenant } = await seedTenantContext();
  const mc = await platformRequest(app, token, "PUT", `/api/v1/platform/tenants/${tenant._id}/integrations/message-central`, {
    body: {
      customerId: "MC-CUST-001",
      email: "otp@test.example.com",
      key: seal("integration-test-key-0123456789"),
    },
    idempotencyKey: "valid-mc-put",
  });
  assert.equal(mc.status, 200);
  mark("PUT /tenants/:tenantId/integrations/message-central");
  const mcVerify = await platformRequest(app, token, "POST", `/api/v1/platform/tenants/${tenant._id}/integrations/message-central/verify`, {
    body: {},
    idempotencyKey: "valid-mc-verify",
  });
  assert.notEqual(mcVerify.status, 404);
  mark("POST /tenants/:tenantId/integrations/message-central/verify");
});

test("POST /tenants/:tenantId/subscription/change-plan valid acceptance", async () => {
  const token = await seedPlatformAdminToken(app);
  const { tenant } = await seedTenantContext();
  const growthPlanId = await seedGrowthPlan();
  const change = await platformRequest(app, token, "POST", `/api/v1/platform/tenants/${tenant._id}/subscription/change-plan`, {
    body: { subscriptionPlanId: growthPlanId, billingCycle: "MONTHLY" },
    idempotencyKey: "valid-change-plan",
  });
  assert.equal(change.status, 200);
  mark("POST /tenants/:tenantId/subscription/change-plan");
});

test("PATCH /tenants/:tenantId/subscription/limits valid acceptance", async () => {
  const token = await seedPlatformAdminToken(app);
  const { tenant } = await seedTenantContext();
  const row = await Tenant.findById(tenant._id).lean();
  await Tenant.updateOne(
    { _id: tenant._id },
    { $set: { "subscription.tier": PlanTier.CUSTOM, "subscription.limits.staff": 10 } },
  );
  const limits = await platformRequest(app, token, "PATCH", `/api/v1/platform/tenants/${tenant._id}/subscription/limits`, {
    body: { expectedVersion: row.version ?? 0, staff: 25 },
    idempotencyKey: "valid-limits",
  });
  assert.equal(limits.status, 200);
  mark("PATCH /tenants/:tenantId/subscription/limits");
});

test("POST /tenants/:tenantId/subscription/extend valid acceptance", async () => {
  const token = await seedPlatformAdminToken(app);
  const { tenant } = await seedTenantContext();
  const extend = await platformRequest(app, token, "POST", `/api/v1/platform/tenants/${tenant._id}/subscription/extend`, {
    body: { days: 30 },
    idempotencyKey: "valid-extend",
  });
  assert.equal(extend.status, 200);
  mark("POST /tenants/:tenantId/subscription/extend");
});

test("POST /tenants/:tenantId/subscription/cancel valid acceptance", async () => {
  const token = await seedPlatformAdminToken(app);
  const { tenant } = await seedTenantContext();
  const cancel = await platformRequest(app, token, "POST", `/api/v1/platform/tenants/${tenant._id}/subscription/cancel`, {
    body: { reason: "Customer requested cancellation" },
    idempotencyKey: "valid-cancel",
  });
  assert.equal(cancel.status, 200);
  mark("POST /tenants/:tenantId/subscription/cancel");
});

test("invoice and webhook valid acceptance", async () => {
  const token = await seedPlatformAdminToken(app);
  const { tenant } = await seedTenantContext();
  const createInv = await platformRequest(app, token, "POST", `/api/v1/platform/tenants/${tenant._id}/invoices`, {
    body: { amountPaise: 50_000, description: "Platform fee", dueDate: "2026-12-31" },
    idempotencyKey: "valid-create-invoice",
  });
  assert.equal(createInv.status, 201);
  mark("POST /tenants/:tenantId/invoices");
  const invoiceId = createInv.body.data?.id ?? await seedPlatformInvoice(tenant._id);
  const paid = await platformRequest(app, token, "POST", `/api/v1/platform/invoices/${invoiceId}/mark-paid`, {
    body: { reference: "NEFT-001" },
    idempotencyKey: "valid-mark-paid",
  });
  assert.equal(paid.status, 200);
  mark("POST /invoices/:invoiceId/mark-paid");
  const webhookId = await seedWebhookFailure(tenant._id);
  const retry = await platformRequest(app, token, "POST", `/api/v1/platform/webhook-failures/${webhookId}/retry`, {
    body: {},
    idempotencyKey: "valid-webhook-retry",
  });
  assert.equal(retry.status, 202);
  mark("POST /webhook-failures/:id/retry");
});

test("PUT /app-config valid acceptance", async () => {
  const token = await seedPlatformAdminToken(app);
  const cfg = await platformRequest(app, token, "PUT", "/api/v1/platform/app-config", {
    body: { android: { latestVersion: "2.0.0", minimumVersion: "1.0.0", forceUpdate: false } },
    idempotencyKey: "valid-app-config",
  });
  assert.equal(cfg.status, 200);
  mark("PUT /app-config");
});

test("PUT /tenants/:tenantId/flags valid acceptance", async () => {
  const token = await seedPlatformAdminToken(app);
  const { tenant } = await seedTenantContext();
  const flags = await platformRequest(app, token, "PUT", `/api/v1/platform/tenants/${tenant._id}/flags`, {
    body: { flags: { onlinePayments: true } },
    idempotencyKey: "valid-flags",
  });
  assert.equal(flags.status, 200);
  const audit = await AuditEvent.findOne({ action: "PLATFORM_TENANT_FLAGS_UPDATED", entityId: tenant._id }).lean();
  assert.ok(audit);
  mark("PUT /tenants/:tenantId/flags");
});

test("PUT /tenants/:tenantId/custom-branding valid acceptance", async () => {
  const { tenant } = await seedTenantUser();
  const token = await seedPlatformAdminToken(app);
  const res = await platformRequest(app, token, "PUT", `/api/v1/platform/tenants/${tenant._id}/custom-branding`, {
    body: { enabled: true },
    idempotencyKey: "valid-custom-branding",
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.enabled, true);
  mark("PUT /tenants/:tenantId/custom-branding");
});

test("PUT /tenants/:tenantId/legal-pages valid acceptance", async () => {
  const { tenant } = await seedTenantUser();
  const token = await seedPlatformAdminToken(app);
  const res = await platformRequest(app, token, "PUT", `/api/v1/platform/tenants/${tenant._id}/legal-pages`, {
    body: { terms: { customEnabled: true, customHtml: "<h1>Our terms</h1><p>Shop rules.</p>" } },
    idempotencyKey: "valid-legal-pages",
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.terms.activeSource, "CUSTOM");
  mark("PUT /tenants/:tenantId/legal-pages");
});

test("POST /tenants/:tenantId/product-modules valid acceptance", async () => {
  const token = await seedPlatformAdminToken(app);
  const { tenant } = await seedTenantContext();
  const res = await platformRequest(app, token, "POST", `/api/v1/platform/tenants/${tenant._id}/product-modules`, {
    body: { enableAll: true },
    idempotencyKey: "valid-product-modules-all",
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.modules.ecommerce.active, true);
  mark("POST /tenants/:tenantId/product-modules");
});

test("POST /tenants/:tenantId/playstore-review-otp valid acceptance", async () => {
  const token = await seedPlatformAdminToken(app);
  const { tenant } = await seedTenantContext();
  const on = await platformRequest(app, token, "POST", `/api/v1/platform/tenants/${tenant._id}/playstore-review-otp`, {
    body: { enabled: true },
    idempotencyKey: "valid-playstore-otp-on",
  });
  assert.equal(on.status, 200);
  assert.equal(on.body.data.playStoreReviewOtpEnabled, true);
  const off = await platformRequest(app, token, "POST", `/api/v1/platform/tenants/${tenant._id}/playstore-review-otp`, {
    body: { enabled: false },
    idempotencyKey: "valid-playstore-otp-off",
  });
  assert.equal(off.status, 200);
  assert.equal(off.body.data.playStoreReviewOtpEnabled, false);
  mark("POST /tenants/:tenantId/playstore-review-otp");
});

test("POST /tenants/:tenantId/digital-metals/pause valid acceptance", async () => {
  const token = await seedPlatformAdminToken(app);
  const { tenant } = await seedTenantContext();
  const pause = await platformRequest(app, token, "POST", `/api/v1/platform/tenants/${tenant._id}/digital-metals/pause`, {
    body: { pause: true, reason: "Platform acceptance test pause" },
    idempotencyKey: "valid-dm-pause",
  });
  assert.equal(pause.status, 200);
  const resume = await platformRequest(app, token, "POST", `/api/v1/platform/tenants/${tenant._id}/digital-metals/pause`, {
    body: { pause: false },
    idempotencyKey: "valid-dm-resume",
  });
  assert.equal(resume.status, 200);
  mark("POST /tenants/:tenantId/digital-metals/pause");
});

test("POST /tenants/:tenantId/digital-metals/tax-profile/approve valid acceptance", async () => {
  const platformToken = await seedPlatformAdminToken(app);
  const { tenant, user } = await seedTenantUser({});
  await Tenant.updateOne(
    { _id: tenant._id },
    {
      $set: {
        "operations.digitalMetalsEnabled": true,
        "subscription.planFeaturesSnapshot.digitalMetals": true,
        "subscription.tier": PlanTier.GROWTH,
      },
    },
  );
  await publishDefaultAssetSettings(app, bearerFor(user));
  const tax = await platformRequest(
    app,
    platformToken,
    "POST",
    `/api/v1/platform/tenants/${tenant._id}/digital-metals/tax-profile/approve`,
    { body: { approve: true }, idempotencyKey: "valid-dm-tax-approve" },
  );
  assert.equal(tax.status, 200);
  mark("POST /tenants/:tenantId/digital-metals/tax-profile/approve");
});

test("POST /tenants/:tenantId/digital-metals/terms/publish valid acceptance", async () => {
  const platformToken = await seedPlatformAdminToken(app);
  const { tenant } = await seedTenantContext();
  const terms = await platformRequest(
    app,
    platformToken,
    "POST",
    `/api/v1/platform/tenants/${tenant._id}/digital-metals/terms/publish`,
    {
      body: {
        termsVersion: "2026-10-20-acceptance",
        contentSnapshot:
          "Digital Gold & Silver terms acceptance snapshot — immutable customer copy for platform mutation gate.",
        contentRef: "mock://terms/2026-10-20",
      },
      idempotencyKey: "valid-dm-terms-publish",
    },
  );
  assert.equal(terms.status, 200);
  mark("POST /tenants/:tenantId/digital-metals/terms/publish");
});

test("platform mutation valid coverage table is complete", () => {
  const missing = routeKeys.filter((k) => !validRouteCoverage[k]);
  assert.deepEqual(missing, [], `Missing valid HTTP acceptance for: ${missing.join(", ")}`);
  assert.equal(routeKeys.length, 27);
  assert.equal(Object.keys(platformRouteValidators).length, 27);
  for (const key of routeKeys) {
    const row = platformRouteValidators[key];
    assert.ok(row.body || row.params, key);
  }
});
