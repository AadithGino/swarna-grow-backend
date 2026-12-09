import test, { mock } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { createApp } from "../src/app.js";
import { storedGatewayCredentialsOrNull } from "../src/lib/phonepe-gateway-account.js";
import { monthKey } from "../src/lib/date.js";
import { buildFlexibleSchemeCycleRows } from "../src/lib/calendar-cycle.js";
import { Payment, PaymentLink, Scheme, Session, Tenant } from "../src/models/index.js";
import { createId } from "../src/lib/ids.js";
import { sealIntegrationSecret } from "../src/lib/crypto.js";
import { signAccessToken } from "../src/services/token.service.js";
import { TenantRole } from "../src/constants/enums.js";
import { phonePeProvider } from "../src/integrations/phonepe.provider.js";
import { resolvePhonePeExpiryDecision } from "../src/lib/phonepe-expiry-provider.js";
import { bearerFor, resetTestDb, seedCustomer, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";

const app = createApp();
const redirectUrl = "http://localhost:5173/pay/return";

test.before(async () => { await startTestDb(); });
test.after(async () => { await stopTestDb(); });
test.beforeEach(async () => { await resetTestDb(); mock.restoreAll(); });


async function seedFreePhaseScheme({ startDate, freeCycles = 2, durationMonths = 4, positionVersion = 0 } = {}) {
  const { tenant, branch, user } = await seedTenantUser({ role: TenantRole.TENANT_OWNER });
  const customer = await seedCustomer({ tenantId: tenant._id, branchId: branch._id });
  const cycles = buildFlexibleSchemeCycleRows({
    startDate,
    durationMonths,
    firstInstallmentMode: "COLLECT_NOW",
  });
  const flexRules = {
    flexiblePhaseCycles: freeCycles,
    cappedPhaseCycles: durationMonths - freeCycles,
    flexiblePhase: {
      minimumPaymentPaise: 10_000,
      maximumPaymentPaise: 2_500_000,
      paymentIncrementPaise: 1_000,
      minTotalPaise: 0,
      paymentsRequiredPerCycle: 0,
    },
    cappedPhase: {
      minimumPaymentPaise: 10_000,
      paymentIncrementPaise: 1_000,
      allowFinalRemainderBelowMinimum: true,
      allowFutureCyclePayment: false,
      maxAdvanceCycles: 0,
    },
  };
  const scheme = await Scheme.create({
    _id: createId("scheme"),
    tenantId: tenant._id,
    branchId: branch._id,
    customerId: customer._id,
    planId: createId("schemePlan"),
    enrollmentNumber: `ENR-PLK-${Date.now()}`,
    planSnapshot: { paymentPattern: "FLEXIBLE", flexibleRules: flexRules },
    valueBasis: "CASH",
    paymentPattern: "FLEXIBLE",
    status: "ACTIVE",
    flexiblePhase: "FLEXIBLE",
    startDate,
    maturityDate: cycles.at(-1).expiresAt,
    cycles,
    positionVersion,
    ledgerNextSequence: 0,
    createdBy: user._id,
  });
  return { tenant, branch, user, customer, scheme, cycles, flexRules };
}

async function customerBearer({ tenant, customer }) {
  const session = await Session.create({
    _id: createId("session"),
    customerId: customer._id,
    tenantId: tenant._id,
    deviceId: "test-device",
    familyId: createId("family"),
    refreshTokenHash: createId("refresh"),
    platform: "android",
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  return signAccessToken({
    id: customer._id,
    type: "CUSTOMER",
    tenantId: tenant._id,
    branchId: customer.branchId,
    role: "CUSTOMER",
    permissions: [],
    deviceId: "test-device",
    securityVersion: customer.securityVersion ?? 0,
    sessionId: session._id,
  });
}


async function postAdminPaymentLink(token, body) {
  return request(app)
    .post("/api/v1/admin/payment-links")
    .set("authorization", `Bearer ${token}`)
    .set("x-idempotency-key", randomUUID())
    .send(body);
}


function intentBody(scheme, amountPaise = 25_000) {
  return {
    amountPaise,
    redirectUrl,
    expectedPositionVersion: scheme.positionVersion ?? 0,
  };
}

function branchAccount(branchId, overrides = {}) {
  return {
    accountId: `gwa_${branchId}`,
    branchId,
    provider: "PHONEPE",
    clientId: `BRANCH_${branchId}`,
    clientSecret: sealIntegrationSecret("branch-secret"),
    clientVersion: 1,
    webhookUsername: "branchhook",
    webhookPassword: sealIntegrationSecret("branchpass"),
    environment: "SANDBOX",
    verificationStatus: "VERIFIED",
    active: true,
    ...overrides,
  };
}

async function setAccounts(tenantId, accounts) {
  await Tenant.updateOne(
    { _id: tenantId },
    {
      $set: {
        "integrationSecrets.phonepe": {
          provider: "PHONEPE",
          clientId: "MAIN_CLIENT",
          clientSecret: sealIntegrationSecret("main-secret"),
          clientVersion: 1,
          webhookUsername: "mainhook",
          webhookPassword: sealIntegrationSecret("mainpass"),
          environment: "SANDBOX",
          verificationStatus: "VERIFIED",
        },
        "integrationSecrets.phonepeBranchAccounts": accounts,
      },
    },
  );
}

/** Records the merchant client id each checkout was started with, then runs the mock provider. */
function recordCheckoutClients() {
  const seen = [];
  for (const name of ["createPayment", "createSdkOrder"]) {
    const original = phonePeProvider[name].bind(phonePeProvider);
    mock.method(phonePeProvider, name, async (args) => {
      seen.push(args.credentials?.clientId ?? null);
      return original(args);
    });
  }
  return seen;
}


test("a payment link for a branch with an active account is paid into that branch's merchant", async () => {
  const current = monthKey();
  const { tenant, branch, scheme, user } = await seedFreePhaseScheme({ startDate: `${current}-01` });
  await setAccounts(tenant._id, [branchAccount(branch._id)]);
  const seen = recordCheckoutClients();
  const created = await postAdminPaymentLink(bearerFor(user), { schemeId: scheme._id, amountPaise: 25_000, expectedPositionVersion: 0 });
  assert.equal(created.status, 201);
  const initiated = await request(app)
    .post(`/api/v1/public/pay/${created.body.data.token}/initiate`)
    .set("x-idempotency-key", randomUUID())
    .send({ redirectUrl });
  assert.equal(initiated.status, 200);
  const payment = await Payment.findById(initiated.body.data.paymentId).lean();
  assert.equal(payment.gatewayAccountKey, `branch:${branch._id}:gwa_${branch._id}`);
  assert.equal((await PaymentLink.findOne({ schemeId: scheme._id }).lean()).gatewayAccountKey, `branch:${branch._id}:gwa_${branch._id}`);
  assert.deepEqual(seen, [`BRANCH_${branch._id}`]);
});

test("an app instalment uses the main merchant while the branch account is paused or unverified", async () => {
  const current = monthKey();
  const { tenant, branch, customer, scheme } = await seedFreePhaseScheme({ startDate: `${current}-01` });
  await setAccounts(tenant._id, [branchAccount(branch._id, { active: false })]);
  const seen = recordCheckoutClients();
  const response = await request(app)
    .post(`/api/v1/app/schemes/${scheme._id}/payment-intents`)
    .set("authorization", `Bearer ${await customerBearer({ tenant, customer })}`)
    .set("x-idempotency-key", randomUUID())
    .send(intentBody(scheme));
  assert.equal(response.status, 201);
  const payment = await Payment.findOne({ schemeId: scheme._id }).lean();
  assert.equal(payment.gatewayAccountKey, "MAIN");
  assert.deepEqual(seen, ["MAIN_CLIENT"]);
});

test("an app instalment on a branch with an active account uses that merchant", async () => {
  const current = monthKey();
  const { tenant, branch, customer, scheme } = await seedFreePhaseScheme({ startDate: `${current}-01` });
  await setAccounts(tenant._id, [branchAccount(branch._id)]);
  const seen = recordCheckoutClients();
  const response = await request(app)
    .post(`/api/v1/app/schemes/${scheme._id}/payment-intents`)
    .set("authorization", `Bearer ${await customerBearer({ tenant, customer })}`)
    .set("x-idempotency-key", randomUUID())
    .send(intentBody(scheme));
  assert.equal(response.status, 201);
  assert.equal((await Payment.findOne({ schemeId: scheme._id }).lean()).gatewayAccountKey, `branch:${branch._id}:gwa_${branch._id}`);
  assert.deepEqual(seen, [`BRANCH_${branch._id}`]);
});

async function pendingPayment({ tenant, branch, scheme }, gatewayAccountKey) {
  return Payment.create({
    _id: createId("payment"),
    tenantId: tenant._id,
    branchId: branch._id,
    schemeId: scheme._id,
    customerId: scheme.customerId,
    receiptNumber: `PENDING-${createId("paymentIntent")}`,
    gatewayMerchantOrderId: createId("paymentIntent"),
    ...(gatewayAccountKey ? { gatewayAccountKey } : {}),
    amountPaise: 25_000,
    mode: "ONLINE_GATEWAY",
    status: "PENDING",
    source: "CUSTOMER_APP",
  });
}

function recordStatusClients(state = "PENDING") {
  const seen = [];
  mock.method(phonePeProvider, "getOrderStatus", async (_id, credentials) => {
    seen.push(credentials?.clientId ?? null);
    return { state };
  });
  return seen;
}

test("status checks for an older branch payment use that branch merchant even after it is paused", async () => {
  const current = monthKey();
  const fixture = await seedFreePhaseScheme({ startDate: `${current}-01` });
  await setAccounts(fixture.tenant._id, [branchAccount(fixture.branch._id, { active: false })]);
  const payment = await pendingPayment(fixture, `branch:${fixture.branch._id}:gwa_${fixture.branch._id}`);
  const seen = recordStatusClients();
  const decision = await resolvePhonePeExpiryDecision(payment.toObject());
  assert.equal(decision.decision, "DEFER");
  assert.deepEqual(seen, [`BRANCH_${fixture.branch._id}`]);
});

test("payments from before branch accounts are checked with the main merchant", async () => {
  const current = monthKey();
  const fixture = await seedFreePhaseScheme({ startDate: `${current}-01` });
  await setAccounts(fixture.tenant._id, [branchAccount(fixture.branch._id)]);
  const payment = await pendingPayment(fixture, null);
  const seen = recordStatusClients();
  await resolvePhonePeExpiryDecision(payment.toObject());
  assert.deepEqual(seen, ["MAIN_CLIENT"]);
});

test("a branch payment whose account is gone gets no credentials, never the main merchant's", async () => {
  const current = monthKey();
  const fixture = await seedFreePhaseScheme({ startDate: `${current}-01` });
  await setAccounts(fixture.tenant._id, []);
  const payment = await pendingPayment(fixture, `branch:${fixture.branch._id}:gwa_${fixture.branch._id}`);
  const tenant = await Tenant.findById(fixture.tenant._id).select("+integrationSecrets").lean();
  assert.equal(await storedGatewayCredentialsOrNull(tenant, payment.toObject(), "Payment"), null);
  // Live mode treats missing credentials as "retry later" (see phonepe-expiry-provider), never as failed.
});

test("a row loaded without the key still resolves the stored branch account", async () => {
  const current = monthKey();
  const fixture = await seedFreePhaseScheme({ startDate: `${current}-01` });
  await setAccounts(fixture.tenant._id, [branchAccount(fixture.branch._id)]);
  const payment = await pendingPayment(fixture, `branch:${fixture.branch._id}:gwa_${fixture.branch._id}`);
  const narrow = await Payment.findById(payment._id).select("_id tenantId gatewayMerchantOrderId receiptNumber").lean();
  const seen = recordStatusClients();
  await resolvePhonePeExpiryDecision(narrow);
  assert.deepEqual(seen, [`BRANCH_${fixture.branch._id}`]);
});
