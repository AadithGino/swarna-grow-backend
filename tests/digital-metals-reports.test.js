import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createApp } from "../src/app.js";
import { PlanTier } from "../src/constants/enums.js";
import {
  DigitalMetalBuyOrder,
  DigitalMetalRateVersion,
  DigitalMetalRedemptionOrder,
  DigitalMetalSellOrder,
  DigitalMetalWallet,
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

function reportQuery() {
  return { period: "CUSTOM", from: FROM, to: TO, limit: 50 };
}

test("digital metals reports summarise trading, orders, holdings and redemption", async () => {
  const { tenant, customer, branch, user } = await seedFixture();
  await enableDigitalMetals(tenant._id);
  const token = bearerFor(user);
  const expires = new Date("2026-03-16T12:00:00+05:30");

  await DigitalMetalBuyOrder.create({
    _id: "dmbo_report_in",
    tenantId: tenant._id,
    customerId: customer._id,
    branchId: branch._id,
    quoteId: "dmq_report_buy_in",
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
    idempotencyKey: "buy-in",
  });
  await DigitalMetalBuyOrder.create({
    _id: "dmbo_report_out",
    tenantId: tenant._id,
    customerId: customer._id,
    branchId: branch._id,
    quoteId: "dmq_report_buy_out",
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
    idempotencyKey: "buy-out",
  });
  await DigitalMetalSellOrder.create({
    _id: "dmso_report_in",
    tenantId: tenant._id,
    customerId: customer._id,
    branchId: branch._id,
    quoteId: "dmq_report_sell_in",
    reservationId: "dmres_report_sell_in",
    status: "EXECUTED",
    metal: "GOLD",
    finenessPpm: 999_000,
    quantityUg: 500_000,
    settlementPaise: 300_000,
    quoteExpiresAt: expires,
    termsAcceptedAt: IN_PERIOD,
    executedAt: IN_PERIOD,
    createdAt: IN_PERIOD,
    idempotencyKey: "sell-in",
  });
  await DigitalMetalWallet.create({
    _id: "dmw_report_gold",
    tenantId: tenant._id,
    customerId: customer._id,
    branchId: branch._id,
    metal: "GOLD",
    finenessPpm: 999_000,
    heldUg: 1_500_000,
    reservedUg: 0,
  });
  await DigitalMetalRateVersion.create({
    _id: "dmrv_report_gold",
    tenantId: tenant._id,
    metal: "GOLD",
    finenessPpm: 999_000,
    customerBuyRatePerGramPaise: 800_000,
    customerSellRatePerGramPaise: 760_000,
    effectiveAt: new Date("2026-03-01T00:00:00+05:30"),
    publishedAt: new Date("2026-03-01T00:00:00+05:30"),
    sequence: 1,
  });
  await DigitalMetalRedemptionOrder.create({
    _id: "dmro_report_in",
    tenantId: tenant._id,
    customerId: customer._id,
    branchId: branch._id,
    quoteId: "dmq_report_redeem_in",
    catalogueItemId: "dmcat_report",
    catalogueVersion: 1,
    reservationId: "dmres_report_redeem",
    status: "COMPLETED",
    metal: "GOLD",
    finenessPpm: 999_000,
    quantityUg: 1_000_000,
    unitCount: 1,
    chargeTotalPaise: 25_000,
    fulfilmentMode: "PICKUP",
    quoteExpiresAt: expires,
    chargePaymentExpiresAt: expires,
    termsAcceptedAt: IN_PERIOD,
    completedAt: IN_PERIOD,
    createdAt: IN_PERIOD,
    idempotencyKey: "redeem-in",
  });

  const trading = await request(app)
    .get("/api/v1/admin/digital-metals/reports/DIGITAL_METALS_TRADING")
    .query(reportQuery())
    .set("Authorization", `Bearer ${token}`);
  assert.equal(trading.status, 200, trading.body?.error?.message);
  const buyCollected = trading.body.data.summary.find((row) => row.key === "BUY_COLLECTED");
  const sellSettled = trading.body.data.summary.find((row) => row.key === "SELL_SETTLED");
  const net = trading.body.data.summary.find((row) => row.key === "NET_INFLOW");
  assert.equal(buyCollected.value.amountPaise, 1_500_000);
  assert.equal(sellSettled.value.amountPaise, 300_000);
  assert.equal(net.value.amountPaise, 1_200_000);
  assert.ok(trading.body.data.charts.tradingTrend);
  assert.ok(trading.body.data.rows.length >= 1);

  const orders = await request(app)
    .get("/api/v1/admin/digital-metals/reports/DIGITAL_METALS_ORDERS")
    .query(reportQuery())
    .set("Authorization", `Bearer ${token}`);
  assert.equal(orders.status, 200, orders.body?.error?.message);
  assert.equal(orders.body.data.summary.find((row) => row.key === "BUYS_PLACED").value, 1);
  assert.equal(orders.body.data.summary.find((row) => row.key === "SELLS_PLACED").value, 1);
  assert.equal(orders.body.data.rows.length, 2);

  const holdings = await request(app)
    .get("/api/v1/admin/digital-metals/reports/DIGITAL_METALS_HOLDINGS")
    .query(reportQuery())
    .set("Authorization", `Bearer ${token}`);
  assert.equal(holdings.status, 200, holdings.body?.error?.message);
  assert.equal(holdings.body.data.summary.find((row) => row.key === "HOLDERS").value, 1);
  assert.equal(holdings.body.data.summary.find((row) => row.key === "LIABILITY").value.amountPaise, 1_140_000);
  assert.equal(holdings.body.data.rows[0].held.weightDisplay, "1.500 g");

  const redemption = await request(app)
    .get("/api/v1/admin/digital-metals/reports/DIGITAL_METALS_REDEMPTION")
    .query(reportQuery())
    .set("Authorization", `Bearer ${token}`);
  assert.equal(redemption.status, 200, redemption.body?.error?.message);
  assert.equal(redemption.body.data.summary.find((row) => row.key === "COMPLETED").value, 1);
  assert.equal(redemption.body.data.summary.find((row) => row.key === "CHARGES").value.amountPaise, 25_000);
});

test("digital metals reports stay closed when the plan does not include the module", async () => {
  const { user } = await seedFixture();
  const token = bearerFor(user);
  const res = await request(app)
    .get("/api/v1/admin/digital-metals/reports/DIGITAL_METALS_TRADING")
    .query(reportQuery())
    .set("Authorization", `Bearer ${token}`);
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, "FEATURE_NOT_ENTITLED");
});
