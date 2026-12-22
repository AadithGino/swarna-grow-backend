import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createApp } from "../src/app.js";
import { PlanTier } from "../src/constants/enums.js";
import {
  DigitalMetalBuyOrder,
  DigitalMetalPayable,
  DigitalMetalSellOrder,
  Tenant,
} from "../src/models/index.js";
import { bearerFor, resetTestDb, seedFixture, startTestDb, stopTestDb } from "./helpers/db.js";

const app = createApp();
const FROM = "2026-03-01";
const TO = "2026-03-31";
const IN_PERIOD = new Date("2026-03-15T12:00:00+05:30");
const OUT_PERIOD = new Date("2026-02-10T12:00:00+05:30");

test.before(async () => {
  await startTestDb();
});
test.after(async () => {
  await stopTestDb();
});
test.beforeEach(async () => {
  await resetTestDb();
});

async function enableDigitalMetals(tenantId) {
  await Tenant.updateOne(
    { _id: tenantId },
    {
      $set: {
        "subscription.planFeaturesSnapshot.digitalMetals": true,
        "subscription.tier": PlanTier.GROWTH,
        "operations.digitalMetalsEnabled": true,
      },
    },
  );
}

test("digital metals purchase and sell lists honour date and metal filters", async () => {
  const { tenant, customer, branch, user } = await seedFixture();
  await enableDigitalMetals(tenant._id);
  const token = bearerFor(user);
  const expires = new Date("2026-03-16T12:00:00+05:30");

  await DigitalMetalBuyOrder.create({
    _id: "dmbo_list_in",
    tenantId: tenant._id,
    customerId: customer._id,
    branchId: branch._id,
    quoteId: "dmq_list_buy_in",
    status: "CREDITED",
    metal: "GOLD",
    finenessPpm: 999_000,
    quantityUg: 2_000_000,
    totalPayablePaise: 1_500_000,
    quoteExpiresAt: expires,
    paymentAcceptanceExpiresAt: expires,
    termsAcceptedAt: IN_PERIOD,
    creditedAt: IN_PERIOD,
    createdAt: IN_PERIOD,
    idempotencyKey: "buy-list-in",
  });
  await DigitalMetalBuyOrder.create({
    _id: "dmbo_list_silver",
    tenantId: tenant._id,
    customerId: customer._id,
    branchId: branch._id,
    quoteId: "dmq_list_buy_silver",
    status: "PAYMENT_FAILED",
    metal: "SILVER",
    finenessPpm: 999_000,
    quantityUg: 10_000_000,
    totalPayablePaise: 200_000,
    quoteExpiresAt: expires,
    paymentAcceptanceExpiresAt: expires,
    termsAcceptedAt: IN_PERIOD,
    createdAt: IN_PERIOD,
    idempotencyKey: "buy-list-silver",
  });
  await DigitalMetalBuyOrder.create({
    _id: "dmbo_list_out",
    tenantId: tenant._id,
    customerId: customer._id,
    branchId: branch._id,
    quoteId: "dmq_list_buy_out",
    status: "CREDITED",
    metal: "GOLD",
    finenessPpm: 999_000,
    quantityUg: 1_000_000,
    totalPayablePaise: 700_000,
    quoteExpiresAt: expires,
    paymentAcceptanceExpiresAt: expires,
    termsAcceptedAt: OUT_PERIOD,
    creditedAt: OUT_PERIOD,
    createdAt: OUT_PERIOD,
    idempotencyKey: "buy-list-out",
  });

  await DigitalMetalPayable.create({
    _id: "dmpaybl_list_paid",
    tenantId: tenant._id,
    customerId: customer._id,
    sellOrderId: "dmso_list_paid",
    amountPaise: 300_000,
    outstandingPaise: 0,
    status: "SETTLED",
    settledAt: IN_PERIOD,
  });
  await DigitalMetalPayable.create({
    _id: "dmpaybl_list_open",
    tenantId: tenant._id,
    customerId: customer._id,
    sellOrderId: "dmso_list_open",
    amountPaise: 180_000,
    outstandingPaise: 180_000,
    status: "OPEN",
  });
  await DigitalMetalSellOrder.create({
    _id: "dmso_list_paid",
    tenantId: tenant._id,
    customerId: customer._id,
    branchId: branch._id,
    quoteId: "dmq_list_sell_paid",
    reservationId: "dmres_list_sell_paid",
    payableId: "dmpaybl_list_paid",
    status: "PAYABLE_OPEN",
    metal: "GOLD",
    finenessPpm: 999_000,
    quantityUg: 500_000,
    settlementPaise: 300_000,
    quoteExpiresAt: expires,
    termsAcceptedAt: IN_PERIOD,
    executedAt: IN_PERIOD,
    createdAt: IN_PERIOD,
    idempotencyKey: "sell-list-paid",
  });
  await DigitalMetalSellOrder.create({
    _id: "dmso_list_open",
    tenantId: tenant._id,
    customerId: customer._id,
    branchId: branch._id,
    quoteId: "dmq_list_sell_open",
    reservationId: "dmres_list_sell_open",
    payableId: "dmpaybl_list_open",
    status: "PAYABLE_OPEN",
    metal: "GOLD",
    finenessPpm: 999_000,
    quantityUg: 400_000,
    settlementPaise: 180_000,
    quoteExpiresAt: expires,
    termsAcceptedAt: IN_PERIOD,
    executedAt: IN_PERIOD,
    createdAt: IN_PERIOD,
    idempotencyKey: "sell-list-open",
  });
  await DigitalMetalSellOrder.create({
    _id: "dmso_list_out",
    tenantId: tenant._id,
    customerId: customer._id,
    branchId: branch._id,
    quoteId: "dmq_list_sell_out",
    reservationId: "dmres_list_sell_out",
    status: "PAYABLE_OPEN",
    metal: "GOLD",
    finenessPpm: 999_000,
    quantityUg: 200_000,
    settlementPaise: 90_000,
    quoteExpiresAt: expires,
    termsAcceptedAt: OUT_PERIOD,
    executedAt: OUT_PERIOD,
    createdAt: OUT_PERIOD,
    idempotencyKey: "sell-list-out",
  });

  const buyList = await request(app)
    .get("/api/v1/admin/digital-metals/buy-orders")
    .query({ from: FROM, to: TO, metal: "GOLD", limit: 20 })
    .set("Authorization", `Bearer ${token}`);
  assert.equal(buyList.status, 200, buyList.body?.error?.message);
  assert.deepEqual(buyList.body.data.items.map((row) => row.id), ["dmbo_list_in"]);

  const buySummary = await request(app)
    .get("/api/v1/admin/digital-metals/buy-orders-summary")
    .query({ from: FROM, to: TO })
    .set("Authorization", `Bearer ${token}`);
  assert.equal(buySummary.status, 200, buySummary.body?.error?.message);
  assert.equal(buySummary.body.data.placedCount, 2);
  assert.equal(buySummary.body.data.creditedCount, 1);
  assert.equal(buySummary.body.data.collected.amountPaise, 1_500_000);
  assert.equal(buySummary.body.data.needsAttentionCount, 1);
  assert.equal(buySummary.body.data.goldCreditedUg, "2000000");
  assert.equal(buySummary.body.data.silverCreditedUg, "0");

  const sellList = await request(app)
    .get("/api/v1/admin/digital-metals/sell-orders")
    .query({ from: FROM, to: TO, status: "PAYABLE_OPEN", limit: 20 })
    .set("Authorization", `Bearer ${token}`);
  assert.equal(sellList.status, 200, sellList.body?.error?.message);
  assert.deepEqual(
    sellList.body.data.items.map((row) => row.id).sort(),
    ["dmso_list_open"],
  );

  const sellSummary = await request(app)
    .get("/api/v1/admin/digital-metals/sell-orders-summary")
    .query({ from: FROM, to: TO })
    .set("Authorization", `Bearer ${token}`);
  assert.equal(sellSummary.status, 200, sellSummary.body?.error?.message);
  assert.equal(sellSummary.body.data.placedCount, 2);
  assert.equal(sellSummary.body.data.paidCount, 1);
  assert.equal(sellSummary.body.data.paid.amountPaise, 300_000);
  assert.equal(sellSummary.body.data.paymentPendingCount, 1);
  assert.equal(sellSummary.body.data.paymentPending.amountPaise, 180_000);
  assert.equal(sellSummary.body.data.settlement.amountPaise, 480_000);
});
