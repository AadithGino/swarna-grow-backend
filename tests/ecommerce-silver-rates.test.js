import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createApp } from "../src/app.js";
import { EcommerceOrder, EcommerceStockReservation, Session, Tenant } from "../src/models/index.js";
import { latestStorefrontRate } from "../src/lib/ecommerce-storefront-rates.js";
import { createId } from "../src/lib/ids.js";
import { signAccessToken } from "../src/services/token.service.js";
import { bearerFor, resetTestDb, seedCustomer, seedTenantUser } from "./helpers/db.js";
import {
  enableEcommercePaymentsTestHarness,
  taxReadyCatalogBody,
  taxReadyFulfilmentBody,
} from "./helpers/ecommerce-checkout-fixtures.js";

const app = createApp();
const api = "/api/v1";
const auth = (token) => ({ Authorization: `Bearer ${token}`, "X-Idempotency-Key": createId("idem") });

async function customerFor(tenant, branch) {
  const customer = await seedCustomer({ tenantId: tenant._id, branchId: branch._id });
  const session = await Session.create({
    _id: createId("session"), customerId: customer._id, tenantId: tenant._id, deviceId: "rates",
    familyId: createId("family"), refreshTokenHash: createId("refresh"), platform: "android",
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  return signAccessToken({
    id: customer._id, type: "CUSTOMER", tenantId: tenant._id, branchId: branch._id, role: "CUSTOMER",
    permissions: [], deviceId: "rates", securityVersion: 0, sessionId: session._id,
  });
}

function expect(response, status) {
  assert.equal(response.status, status, JSON.stringify(response.body));
  return response.body.data;
}

test("silver reprices matching products, invalidates quotes, and preserves an existing mixed order", async () => {
  await resetTestDb();
  enableEcommercePaymentsTestHarness();
  const { tenant, branch, user } = await seedTenantUser({});
  await Tenant.updateOne({ _id: tenant._id }, { $set: {
    "subscription.planFeaturesSnapshot.ecommerce": true,
    "operations.ecommerceEnabled": true,
    "operations.ecommerceSilverEnabled": true,
  } });
  const admin = bearerFor(user);
  const customer = await customerFor(tenant, branch);
  const store = `${api}/admin/ecommerce`;
  const shop = `${api}/app/shop`;
  const publish = (metal, purity, ratePerGramPaise, extra = {}) =>
    request(app).post(`${store}/${metal}-rates`).set(auth(admin)).send({ purity, ratePerGramPaise, ...extra });
  const place = (quoteId) => request(app).post(`${shop}/orders`).set(auth(customer)).send({ quoteId });
  const quote = () => request(app).post(`${shop}/quotes`).set(auth(customer)).send({
    fulfilmentMode: "BRANCH_PICKUP", pickupBranchId: branch._id,
  });
  const preview = (id) => request(app).get(`${shop}/products/${id}`).set(auth(customer));

  expect(await request(app).put(`${store}/tax-settings`).set(auth(admin)).send(taxReadyCatalogBody()), 200);
  expect(await request(app).put(`${store}/fulfilment-settings`).set(auth(admin)).send(taxReadyFulfilmentBody(branch._id)), 200);
  expect(await publish("silver", "925", 10_000), 201);
  expect(await publish("silver", "999", 13_000), 201);
  expect(await publish("gold", "22K", 750_000), 201);
  expect(await publish("silver", "22K", 750_000), 400);
  expect(await publish("gold", "925", 10_000), 400);
  const future = new Date(Date.now() + 3_600_000);
  const scheduled = expect(await publish("silver", "925", 19_000, { effectiveTiming: "SCHEDULED", effectiveAt: future.toISOString() }), 201);
  assert.equal((await latestStorefrontRate(tenant._id, "SILVER", "925", { at: future }))._id, scheduled.id);
  assert.equal(await latestStorefrontRate(createId("tenant"), "SILVER", "925"), null);
  const duplicateKey = auth(admin);
  const write = () => request(app).post(`${store}/silver-rates`).set(duplicateKey).send({ purity: "999", ratePerGramPaise: 13_000 });
  const original = expect(await write(), 201);
  assert.equal(expect(await write(), 201).id, original.id);

  async function product(fields) {
    const draft = expect(await request(app).post(`${store}/products`).set(auth(admin)).send({
      taxClassification: "GST_3", ...fields,
    }), 201);
    expect(await request(app).post(`${store}/products/${draft.id}/publish`).set(auth(admin)).send({
      expectedVersion: draft.version,
    }), 200);
    return draft.id;
  }

  const silverFields = {
    priceMode: "SILVER_RATE_BASED", silverWeightMg: 20_000, makingChargeMode: "PERCENT_OF_GOLD",
    makingCharge: { percentBps: 1000 },
  };
  const sterling = await product({ ...silverFields, name: "Sterling", silverPurity: "925" });
  const fine = await product({ ...silverFields, name: "Fine Silver", silverPurity: "999" });
  const gold = await product({
    name: "Gold", priceMode: "GOLD_RATE_BASED", purity: "22K", goldWeightMg: 1000,
    makingChargeMode: "FIXED_PAISE", makingCharge: { fixedPaise: 0 },
  });
  const fixed = await product({ name: "Fixed", priceMode: "FIXED", fixedPricing: { basePricePaise: 100_000 } });
  expect(await request(app).patch(`${store}/inventory/${sterling}`).set(auth(admin)).send({
    stockPolicy: "QUANTITY_TRACKED", quantityOnHand: 1,
  }), 200);
  const saved = expect(await preview(sterling), 200).pricing;
  assert.equal(saved.silver.silverValuePaise, 200_000);
  assert.equal(saved.preTaxSubtotalPaise, 220_000);
  assert.equal(saved.gold, undefined);
  const unaffected = await Promise.all([fine, gold, fixed].map(async (id) => expect(await preview(id), 200).pricing.displayTotalPaise));
  const before = expect(await request(app).get(`${api}/app/home/rates`).set(auth(customer)), 200);
  assert.deepEqual(before.storefrontSilverRates.map(({ purity, ratePerGramPaise }) => [purity, ratePerGramPaise]), [["925", 10_000], ["999", 13_000]]);

  expect(await request(app).put(`${shop}/cart`).set(auth(customer)).send({
    lines: [sterling, gold, fixed].map((productId) => ({ productId, quantity: 1 })),
  }), 200);
  const old = expect(await quote(), 201);
  expect(await publish("silver", "925", 11_000), 201);
  const changed = expect(await preview(sterling), 200);
  assert.equal(changed.pricing.preTaxSubtotalPaise, 242_000);
  assert.deepEqual(await Promise.all([fine, gold, fixed].map(async (id) =>
    expect(await preview(id), 200).pricing.displayTotalPaise)), unaffected);
  const rejected = await place(old.id);
  expect(rejected, 422);
  assert.match(JSON.stringify(rejected.body.error), /SILVER_RATE_CHANGED/);
  const updated = expect(await quote(), 201);
  assert.equal(await EcommerceStockReservation.countDocuments({ quoteId: old.id, releasedAt: null }), 0);
  const order = expect(await place(updated.id), 201);

  expect(await publish("silver", "925", 9500), 201);
  await Tenant.updateOne({ _id: tenant._id }, { $set: { "operations.ecommerceSilverEnabled": false } });
  expect(await preview(sterling), 404);
  expect(await preview(gold), 200);
  const disabled = expect(await request(app).get(`${api}/app/home/rates`).set(auth(customer)), 200);
  assert.deepEqual(disabled.storefrontSilverRates, []);
  const storedOrder = await EcommerceOrder.findById(order.id).lean();
  assert.equal(storedOrder.totalPaise, order.totalPaise);
  assert.equal(storedOrder.lines.find((line) => line.productId === sterling).pricingSnapshot.rateRow.ratePerGramPaise, 11_000);
  assert.equal(storedOrder.lines.find((line) => line.productId === sterling).pricingSnapshot.rateRow.metal, "SILVER");
});
