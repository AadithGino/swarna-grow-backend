import test, { mock } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createApp } from "../src/app.js";
import { EcommerceOrder, EcommercePaymentAttempt, Tenant } from "../src/models/index.js";
import { createId } from "../src/lib/ids.js";
import { sealIntegrationSecret } from "../src/lib/crypto.js";
import { phonePeProvider } from "../src/integrations/phonepe.provider.js";
import { enableEcommercePaymentsTestHarness } from "./helpers/ecommerce-checkout-fixtures.js";
import { quoteAndOrder, seedReady } from "./helpers/ecommerce-payment-test-flow.js";
import { resetTestDb, seedCustomer, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";

const app = createApp();

test.before(async () => { await startTestDb(); });
test.after(async () => { await stopTestDb(); });
test.beforeEach(async () => {
  await resetTestDb();
  mock.restoreAll();
  enableEcommercePaymentsTestHarness();
});

function branchAccount(branchId, overrides = {}) {
  return {
    accountId: `gwa_${branchId}`,
    branchId,
    provider: "PHONEPE",
    clientId: `BRANCH_${branchId}`,
    clientSecret: sealIntegrationSecret("branch-secret"),
    clientVersion: 1,
    webhookUsername: "branch-hook",
    webhookPassword: sealIntegrationSecret("branch-pass"),
    environment: "SANDBOX",
    verificationStatus: "VERIFIED",
    active: true,
    ...overrides,
  };
}

async function pickupOrderWithBranchAccount() {
  const { tenant, user, branch } = await seedTenantUser({});
  const { product } = await seedReady({ tenant, user, branch, app });
  await Tenant.updateOne({ _id: tenant._id }, { $set: { "integrationSecrets.phonepeBranchAccounts": [branchAccount(branch._id)] } });
  const customer = await seedCustomer({ tenantId: tenant._id, branchId: branch._id });
  const order = await quoteAndOrder({ tenant, branch, product, customer, app });
  return { tenant, branch, ...order };
}

function basic(user, pass) {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
}

function completedBody(merchantOrderId, amountPaise, transactionId) {
  return Buffer.from(JSON.stringify({
    type: "CHECKOUT_ORDER_COMPLETED",
    payload: {
      originalMerchantOrderId: merchantOrderId,
      amount: amountPaise,
      currency: "INR",
      state: "COMPLETED",
      paymentDetails: [{ state: "COMPLETED", transactionId }],
    },
  }));
}

test("a pickup order is paid into the pickup branch's merchant, and its webhook is accepted", async () => {
  const { tenant, branch, token, orderId, totalPaise } = await pickupOrderWithBranchAccount();
  const seen = [];
  for (const name of ["createPayment", "createSdkOrder"]) {
    const original = phonePeProvider[name].bind(phonePeProvider);
    mock.method(phonePeProvider, name, async (args) => {
      seen.push(args.credentials?.clientId ?? null);
      return original(args);
    });
  }
  const created = await request(app)
    .post(`/api/v1/app/shop/orders/${orderId}/payment-intents`)
    .set({ authorization: `Bearer ${token}`, "x-idempotency-key": createId("pay") })
    .send({ redirectUrl: "https://example.com/return" });
  assert.equal(created.status, 201);
  const attempt = await EcommercePaymentAttempt.findOne({ orderId }).lean();
  assert.equal(attempt.gatewayAccountKey, `branch:${branch._id}:gwa_${branch._id}`);
  assert.deepEqual(seen, [`BRANCH_${branch._id}`]);

  const res = await request(app)
    .post(`/api/v1/webhooks/phonepe/${tenant._id}`)
    .set("Content-Type", "application/json")
    .set("Authorization", basic("branch-hook", "branch-pass"))
    .send(completedBody(created.body.data.paymentIntent.merchantOrderId, totalPaise, "txn-branch-1"));
  assert.equal(res.status, 200);
});

test("the main account's webhook login still works, and an unknown login is rejected", async () => {
  const { tenant, token, orderId, totalPaise } = await pickupOrderWithBranchAccount();
  const created = await request(app)
    .post(`/api/v1/app/shop/orders/${orderId}/payment-intents`)
    .set({ authorization: `Bearer ${token}`, "x-idempotency-key": createId("pay") })
    .send({ redirectUrl: "https://example.com/return" });
  const body = completedBody(created.body.data.paymentIntent.merchantOrderId, totalPaise, "txn-main-1");
  const bad = await request(app)
    .post(`/api/v1/webhooks/phonepe/${tenant._id}`)
    .set("Content-Type", "application/json")
    .set("Authorization", basic("branch-hook", "wrong"))
    .send(body);
  assert.equal(bad.status, 401);
  const main = await request(app)
    .post(`/api/v1/webhooks/phonepe/${tenant._id}`)
    .set("Content-Type", "application/json")
    .set("Authorization", basic("wh-user", "wh-pass"))
    .send(body);
  assert.equal(main.status, 200);
  assert.ok(await EcommerceOrder.findById(orderId).lean());
});
