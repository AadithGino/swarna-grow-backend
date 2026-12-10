import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createApp } from "../src/app.js";
import {
  EcommerceFulfilmentMode,
  EcommercePriceMode,
  EcommerceStockPolicy,
  PlanTier,
} from "../src/constants/enums.js";
import {
  enableEcommercePaymentsTestHarness,
  taxReadyCatalogBody,
  taxReadyFulfilmentBody,
} from "./helpers/ecommerce-checkout-fixtures.js";
import {
  EcommercePriceQuote,
  EcommerceStockReservation,
  Session,
  Tenant,
} from "../src/models/index.js";
import { createId } from "../src/lib/ids.js";
import * as ecommerce from "../src/services/ecommerce.service.js";
import { bearerFor, resetTestDb, seedCustomer, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";

const app = createApp();

test.before(async () => { await startTestDb(); });
test.after(async () => { await stopTestDb(); });
test.describe("customer app: cart price and support privacy", () => {
  test.beforeEach(async () => {
    await resetTestDb();
    enableEcommercePaymentsTestHarness();
  });

async function enableStore(tenant) {
  await Tenant.updateOne(
    { _id: tenant._id },
    {
      $set: {
        "subscription.planFeaturesSnapshot": { ecommerce: true },
        "subscription.tier": PlanTier.PRO,
        "operations.ecommerceEnabled": true,
      },
    },
  );
}

async function customerToken({ tenant, branch, customer }) {
  const session = await Session.create({
    _id: createId("session"),
    customerId: customer._id,
    tenantId: tenant._id,
    deviceId: "dev",
    familyId: createId("family"),
    refreshTokenHash: createId("refresh"),
    platform: "android",
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  const { signAccessToken } = await import("../src/services/token.service.js");
  return signAccessToken({
    id: customer._id,
    type: "CUSTOMER",
    tenantId: tenant._id,
    branchId: branch._id,
    role: "CUSTOMER",
    permissions: [],
    deviceId: "dev",
    securityVersion: 0,
    sessionId: session._id,
  });
}

async function seedTaxReadyProduct({ tenant, user, branch }) {
  await enableStore(tenant);
  await ecommerce.putTaxSettings({
    auth: { tenantId: tenant._id, id: user._id },
    tenant: { ...tenant.toObject(), subscription: { planFeaturesSnapshot: { ecommerce: true } } },
    body: taxReadyCatalogBody(),
  });
  const adminHeaders = {
    authorization: `Bearer ${bearerFor(user)}`,
    "x-idempotency-key": createId("idem"),
  };
  await request(app)
    .put("/api/v1/admin/ecommerce/fulfilment-settings")
    .set(adminHeaders)
    .send(taxReadyFulfilmentBody(branch._id));
  const product = await ecommerce.createProduct({
    auth: { tenantId: tenant._id, id: user._id },
    tenant: { ...tenant.toObject(), subscription: { planFeaturesSnapshot: { ecommerce: true } } },
    body: {
      name: "Chain",
      slug: `chain-${createId("slug").slice(-10)}`,
      priceMode: EcommercePriceMode.FIXED,
      fixedPricing: { basePricePaise: 100_000 },
      taxClassification: "GST_3",
    },
  });
  await ecommerce.publishProduct({
    auth: { tenantId: tenant._id, id: user._id },
    tenant: { ...tenant.toObject(), subscription: { planFeaturesSnapshot: { ecommerce: true } } },
    params: { productId: product.id },
    body: { expectedVersion: 1 },
  });
  await request(app)
    .patch(`/api/v1/admin/ecommerce/inventory/${product.id}`)
    .set(adminHeaders)
    .send({ stockPolicy: EcommerceStockPolicy.QUANTITY_TRACKED, quantityOnHand: 1 });
  return { product, adminHeaders };
}

async function activeQuoteForCustomer({ tenant, branch, product, customer }) {
  const token = await customerToken({ tenant, branch, customer });
  await request(app)
    .put("/api/v1/app/shop/cart")
    .set({ authorization: `Bearer ${token}`, "x-idempotency-key": createId("c") })
    .send({ lines: [{ productId: product.id, quantity: 1 }] });
  const quoteRes = await request(app)
    .post("/api/v1/app/shop/quotes")
    .set({ authorization: `Bearer ${token}`, "x-idempotency-key": createId("q") })
    .send({
      fulfilmentMode: EcommerceFulfilmentMode.BRANCH_PICKUP,
      pickupBranchId: branch._id,
    });
  assert.equal(quoteRes.status, 201);
  return { token, quoteId: quoteRes.body.data.id };
}

test("asking for a new price does not make a customer's own single piece look sold out", async () => {
  const { tenant, user, branch } = await seedTenantUser({});
  const { product } = await seedTaxReadyProduct({ tenant, user, branch });
  const customer = await seedCustomer({ tenantId: tenant._id, branchId: branch._id });
  const first = await activeQuoteForCustomer({ tenant, branch, product, customer });
  const second = await activeQuoteForCustomer({ tenant, branch, product, customer });
  assert.notEqual(first.quoteId, second.quoteId);
  assert.equal((await EcommercePriceQuote.findById(first.quoteId).lean()).status, "CANCELLED");
  assert.equal(await EcommerceStockReservation.countDocuments({ productId: product.id, releasedAt: null }), 1);

  // Somebody else still cannot take the piece while it is held.
  const other = await seedCustomer({ tenantId: tenant._id, branchId: branch._id, mobile: "9000000102" });
  await assert.rejects(activeQuoteForCustomer({ tenant, branch, product, customer: other }));
});

test("a customer never receives staff-only notes on their support requests", async () => {
  const { Grievance } = await import("../src/models/index.js");
  const { tenant, branch } = await seedTenantUser({});
  const customer = await seedCustomer({ tenantId: tenant._id, branchId: branch._id });
  await Grievance.create({
    _id: createId("grievance"), tenantId: tenant._id, branchId: branch._id, customerId: customer._id,
    ticketNumber: "SG-1", category: "OTHER", subject: "Hello there", description: "Please help me", firstResponseDueAt: new Date(),
    messages: [
      { type: "PUBLIC_REPLY", actorType: "CUSTOMER", actorId: customer._id, body: "Please help me" },
      { type: "INTERNAL_NOTE", actorType: "USER", actorId: "usr_1", body: "staff only" },
      { type: "PUBLIC_REPLY", actorType: "USER", actorId: "usr_1", body: "All done" },
    ],
  });
  const token = await customerToken({ tenant, branch, customer });
  const res = await request(app).get("/api/v1/app/grievances").set({ authorization: `Bearer ${token}` });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data[0].messages.map((m) => m.body), ["Please help me", "All done"]);
});

test("reopening a support request does not hand over staff-only notes", async () => {
  const { Grievance } = await import("../src/models/index.js");
  const { tenant, branch } = await seedTenantUser({});
  const customer = await seedCustomer({ tenantId: tenant._id, branchId: branch._id });
  const row = await Grievance.create({
    _id: createId("grievance"), tenantId: tenant._id, branchId: branch._id, customerId: customer._id,
    ticketNumber: "SG-2", category: "OTHER", subject: "Hello there", description: "Please help me", firstResponseDueAt: new Date(),
    status: "RESOLVED", resolvedAt: new Date(),
    messages: [
      { type: "INTERNAL_NOTE", actorType: "USER", actorId: "usr_1", body: "staff only" },
      { type: "PUBLIC_REPLY", actorType: "USER", actorId: "usr_1", body: "All done" },
    ],
  });
  const token = await customerToken({ tenant, branch, customer });
  const res = await request(app)
    .post(`/api/v1/app/grievances/${row._id}/reopen`)
    .set({ authorization: `Bearer ${token}`, "x-idempotency-key": createId("r") })
    .send({ reason: "Still not fixed", expectedVersion: row.version });
  assert.equal(res.status, 200);
  assert.equal(JSON.stringify(res.body).includes("staff only"), false);
  assert.equal(res.body.data.status, "IN_PROGRESS");
});

test("customers can open the picture of a coin on offer, and no other private upload", async () => {
  const { Upload } = await import("../src/models/index.js");
  const { DigitalMetalRedemptionCatalogItem } = await import("../src/models/digital-metals.models.js");
  const { tenant, user, branch } = await seedTenantUser({});
  const customer = await seedCustomer({ tenantId: tenant._id, branchId: branch._id });
  const upload = (extra = {}) => Upload.create({
    tenantId: tenant._id, ownerId: user._id, purpose: "ECOMMERCE_PRODUCT_IMAGE", fileName: "coin.png",
    contentType: "image/png", objectKey: createId("obj"), status: "UPLOADED", ...extra,
  });
  const coin = await upload();
  const other = await upload();
  const kyc = await upload({ purpose: "KYC_DOCUMENT" });
  await DigitalMetalRedemptionCatalogItem.create({
    tenantId: tenant._id, sku: "C1", label: "1g coin", metal: "GOLD", finenessPpm: 999000, unitQuantityUg: 1_000_000,
    imageUploadIds: [coin._id, kyc._id],
  });
  const token = await customerToken({ tenant, branch, customer });
  const get = (id) => request(app).get(`/api/v1/app/uploads/${id}`).set({ authorization: `Bearer ${token}` });
  const res = await get(coin._id);
  assert.equal(res.status, 200);
  assert.ok(res.body.data.downloadUrl);
  assert.equal((await get(other._id)).status, 403);
  assert.equal((await get(kyc._id)).status, 403);
});
});
