/**
 * Dec 2026: the customer app showed "Sell ₹—" to anyone who had never bought metal, because the
 * sell price only reached customers through a wallet. Both prices must not depend on holdings.
 */
import { randomUUID } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createApp } from "../src/app.js";
import { PlanTier } from "../src/constants/enums.js";
import { today } from "../src/lib/date.js";
import { createId } from "../src/lib/ids.js";
import {
  DigitalMetalQuote,
  DigitalMetalRateVersion,
  DigitalMetalWallet,
  EcommerceGoldRate,
  GoldRate,
  Session,
  Tenant,
} from "../src/models/index.js";
import { signAccessToken } from "../src/services/token.service.js";
import { bearerFor, resetTestDb, seedCustomer, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";
import { makeTenantQuoteReady, publishGoldRate } from "./helpers/digital-metals-live-ready.js";

const app = createApp();
test.before(async () => { await startTestDb(); });
test.after(async () => { await stopTestDb(); });
test.beforeEach(async () => { await resetTestDb(); });

async function setup() {
  const { tenant, branch, user } = await seedTenantUser({});
  await Tenant.updateOne(
    { _id: tenant._id },
    { $set: { "subscription.planFeaturesSnapshot.digitalMetals": true, "subscription.tier": PlanTier.GROWTH, "operations.digitalMetalsEnabled": true } },
  );
  const customer = await seedCustomer({ tenantId: tenant._id, branchId: branch._id });
  const session = await Session.create({
    _id: createId("session"), customerId: customer._id, tenantId: tenant._id, deviceId: "cust",
    familyId: createId("family"), refreshTokenHash: createId("refresh"), platform: "android",
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  const token = signAccessToken({
    id: customer._id, type: "CUSTOMER", tenantId: tenant._id, branchId: branch._id, role: "CUSTOMER",
    permissions: [], deviceId: "cust", securityVersion: 0, sessionId: session._id,
  });
  return { tenant, branch, customer, token, admin: bearerFor(user) };
}

const getRates = (token) =>
  request(app).get("/api/v1/app/digital-metals/rates").set("Authorization", `Bearer ${token}`);
const row = (res, metal) => res.body.data.items.find((i) => i.metal === metal);
const getHomeRates = (token) =>
  request(app).get("/api/v1/app/home/rates").set("Authorization", `Bearer ${token}`);

test("a customer who never bought metal gets the buy and sell price", async () => {
  const { tenant, customer, token, admin } = await setup();
  await makeTenantQuoteReady(app, tenant._id, admin);
  await publishGoldRate(app, admin, { customerBuyRatePerGramPaise: 1_316_000, customerSellRatePerGramPaise: 1_290_000 });
  await publishGoldRate(app, admin, { metal: "SILVER", customerBuyRatePerGramPaise: 17_000, customerSellRatePerGramPaise: 16_700 });

  const res = await getRates(token);
  assert.equal(res.status, 200);
  assert.deepEqual(
    [row(res, "GOLD"), row(res, "SILVER")].map((r) => [r.buyRatePerGramPaise, r.sellRatePerGramPaise, r.status]),
    [[1_316_000, 1_290_000, "OK"], [17_000, 16_700, "OK"]],
  );
  assert.equal(await DigitalMetalWallet.countDocuments({ customerId: customer._id }), 0);
  assert.equal(await DigitalMetalQuote.countDocuments({ customerId: customer._id }), 0, "reading prices writes no quotes");
});

test("a buy quote returns the sell price but does not save it on the quote", async () => {
  const { tenant, token, admin } = await setup();
  await makeTenantQuoteReady(app, tenant._id, admin);
  await publishGoldRate(app, admin, { customerBuyRatePerGramPaise: 1_316_000, customerSellRatePerGramPaise: 1_290_000 });
  const res = await request(app)
    .post("/api/v1/app/digital-metals/quotes/buy")
    .set("Authorization", `Bearer ${token}`)
    .set("X-Idempotency-Key", randomUUID())
    .send({ metal: "GOLD", finenessPpm: 999_000, inputMode: "BUDGET_INR", budgetPaise: 210_000 });
  assert.equal(res.status, 201);
  assert.equal(res.body.data.rateSnapshot.buyRatePerGramPaise, 1_316_000);
  assert.equal(res.body.data.rateSnapshot.sellRatePerGramPaise, 1_290_000);
  const saved = await DigitalMetalQuote.findById(res.body.data.quoteId).lean();
  assert.equal(saved.snapshot.rateSnapshot.sellRatePerGramPaise, undefined);
});

test("stale, scheduled and missing prices are not shown as live", async () => {
  const { tenant, token } = await setup();
  const old = new Date(Date.now() - 25 * 3_600_000);
  const base = { tenantId: tenant._id, finenessPpm: 999_000, customerBuyRatePerGramPaise: 2, customerSellRatePerGramPaise: 1, sequence: 1 };
  await DigitalMetalRateVersion.create({ ...base, _id: createId("dmrv"), metal: "GOLD", effectiveAt: old, publishedAt: old });
  await DigitalMetalRateVersion.create({ ...base, _id: createId("dmrv"), metal: "SILVER", effectiveAt: new Date(Date.now() + 3_600_000), publishedAt: new Date() });
  const res = await getRates(token);
  assert.deepEqual([row(res, "GOLD").status, row(res, "GOLD").sellRatePerGramPaise], ["STALE_RATE", null]);
  assert.deepEqual([row(res, "SILVER").status, row(res, "SILVER").sellRatePerGramPaise], ["RATE_UNAVAILABLE", null]);
});

test("the module switch is respected and login is required", async () => {
  const a = await setup();
  await makeTenantQuoteReady(app, a.tenant._id, a.admin);
  await Tenant.updateOne({ _id: a.tenant._id }, { $set: { "operations.digitalMetalsEnabled": false } });
  assert.deepEqual((await getRates(a.token)).body.data.items, []);
  assert.equal((await request(app).get("/api/v1/app/digital-metals/rates")).status, 401);
});

test("home rates combine branch, storefront and digital prices before the customer has any holdings", async () => {
  const { tenant, branch, token, admin } = await setup();
  const tenantId = tenant._id;
  await Tenant.updateOne({ _id: tenantId }, {
    $set: {
      "subscription.planFeaturesSnapshot.ecommerce": true,
      "operations.ecommerceEnabled": true,
    },
  });
  const fallback = { tenantId, effectiveDate: today(), ratePerGramPaise: 1_150_000 };
  await GoldRate.create(fallback);
  const fallbackResponse = await getHomeRates(token);
  assert.equal(fallbackResponse.status, 200);
  assert.equal(fallbackResponse.body.data.schemeGoldRate.ratePerGramPaise, 1_150_000);
  await GoldRate.create({ ...fallback, branchId: branch._id, ratePerGramPaise: 1_160_000 });

  const effectiveAt = new Date(Date.now() - 60_000);
  const future = new Date(Date.now() + 3_600_000);
  await EcommerceGoldRate.create([
    { tenantId, purity: "18K", effectiveAt, ratePerGramPaise: 980_000, marketRatePerGramPaise: 970_000 },
    { tenantId, purity: "22K", effectiveAt, ratePerGramPaise: 1_170_000 },
    { tenantId, purity: "22K", effectiveAt: future, ratePerGramPaise: 1_500_000 },
    { tenantId: createId("tenant"), purity: "24K", effectiveAt, ratePerGramPaise: 1_300_000 },
  ]);
  await makeTenantQuoteReady(app, tenantId, admin);
  await publishGoldRate(app, admin, { customerBuyRatePerGramPaise: 1_316_000, customerSellRatePerGramPaise: 1_290_000 });
  await publishGoldRate(app, admin, { metal: "SILVER", customerBuyRatePerGramPaise: 17_000, customerSellRatePerGramPaise: 16_700 });

  const response = await getHomeRates(token);
  assert.equal(response.status, 200);
  const { schemeGoldRate, storefrontGoldRates, digitalMetalRates } = response.body.data;
  assert.equal(schemeGoldRate.purity, "22K");
  assert.equal(schemeGoldRate.ratePerGramPaise, 1_160_000);
  assert.deepEqual(storefrontGoldRates, [
    { purity: "18K", ratePerGramPaise: 980_000, effectiveAt: effectiveAt.toISOString() },
    { purity: "22K", ratePerGramPaise: 1_170_000, effectiveAt: effectiveAt.toISOString() },
    { purity: "24K", ratePerGramPaise: null, effectiveAt: null },
  ]);
  const digitalResponse = await getRates(token);
  assert.equal(digitalResponse.status, 200);
  assert.deepEqual(digitalMetalRates, digitalResponse.body.data.items);
  assert.deepEqual(digitalMetalRates.map(({ metal, buyRatePerGramPaise, sellRatePerGramPaise, status }) =>
    [metal, buyRatePerGramPaise, sellRatePerGramPaise, status]), [
    ["GOLD", 1_316_000, 1_290_000, "OK"],
    ["SILVER", 17_000, 16_700, "OK"],
  ]);
});

test("home rates require customer auth and honor disabled modules", async () => {
  const { tenant, token } = await setup();
  await Tenant.updateOne({ _id: tenant._id }, {
    $set: {
      "operations.schemesEnabled": false,
      "operations.ecommerceEnabled": false,
      "operations.digitalMetalsEnabled": false,
    },
  });
  assert.equal((await request(app).get("/api/v1/app/home/rates")).status, 401);
  const response = await getHomeRates(token);
  assert.equal(response.status, 200);
  const { schemeGoldRate, storefrontGoldRates, digitalMetalRates } = response.body.data;
  assert.equal(schemeGoldRate, null);
  assert.deepEqual(storefrontGoldRates, []);
  assert.deepEqual(digitalMetalRates, []);
});
