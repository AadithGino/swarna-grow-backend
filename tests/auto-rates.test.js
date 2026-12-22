import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createApp } from "../src/app.js";
import { Permission } from "../src/constants/permissions.js";
import {
  AUTO_RATE_SOURCE,
  adjustedRatePaise,
  autoRateSettingsOf,
  rateSourceKind,
} from "../src/lib/auto-rates.js";
import {
  AiraGoldBoardReading,
  EcommerceGoldRate,
  EcommercePromotionCampaign,
  GoldRate,
  Tenant,
} from "../src/models/index.js";
import { runAutoRateSync, setAutoRateFetchForTests } from "../src/services/auto-rates.service.js";
import { bearerFor, resetTestDb, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";
import { createId } from "../src/lib/ids.js";

const app = createApp();
const NOON_IST = new Date("2026-12-15T06:30:00Z");

function boardHtml({ date = "15/12/2026", gold22 = 11725, gold18 = 9595 } = {}) {
  return `<h3>Today's Rate (${date})</h3><li>22K916 (1gm) - ₹ ${gold22}</li><li>18K750 (1gm) - ₹ ${gold18}</li><li>Silver (1gm) - ₹ 165</li>`;
}

function stubFetch(html) {
  return async () => ({ ok: true, status: 200, text: async () => html });
}

async function optIn(tenantId, settings) {
  await Tenant.updateOne({ _id: tenantId }, { $set: { "settings.autoRates": settings } });
}

test.before(async () => { await startTestDb(); });
test.after(async () => { setAutoRateFetchForTests(null); await stopTestDb(); });
test.beforeEach(async () => { await resetTestDb(); });

test("margin math keeps integer paise and never goes below one paisa", () => {
  assert.equal(adjustedRatePaise(11725, { type: "NONE" }), 1_172_500);
  assert.equal(adjustedRatePaise(11725, { type: "PERCENT", bps: 100 }), 1_184_225);
  assert.equal(adjustedRatePaise(11725, { type: "PERCENT", bps: -250 }), 1_143_188);
  assert.equal(adjustedRatePaise(11725, { type: "PER_GRAM", paisePerGram: 5_000 }), 1_177_500);
  assert.equal(adjustedRatePaise(0, { type: "NONE" }), null);
  assert.equal(adjustedRatePaise(1, { type: "PER_GRAM", paisePerGram: -100_000 }), null);
  assert.equal(rateSourceKind(AUTO_RATE_SOURCE), "AKGSMA_AUTO");
  assert.equal(rateSourceKind("NEBULA_AUTO"), "NEBULA_AUTO");
  assert.equal(rateSourceKind(undefined), "MANUAL");
  assert.deepEqual(autoRateSettingsOf({}).scheme, {
    enabled: false,
    notify: false,
    source: "AKGSMA",
    interval: "EVERY_10_MIN",
    adjustment: { type: "NONE", bps: 0, paisePerGram: 0 },
  });
  assert.equal(autoRateSettingsOf({}).city, "Ernakulam");
});

test("a tenant that has not opted in gets no rate", async () => {
  await seedTenantUser();
  const result = await runAutoRateSync({ now: NOON_IST, fetchImpl: stubFetch(boardHtml()) });
  assert.equal(result.checked, 0);
  assert.equal(await GoldRate.countDocuments(), 0);
});

test("opted-in scheme rate follows today's board plus the margin, once, and updates when the board changes", async () => {
  const { tenant } = await seedTenantUser();
  await optIn(tenant._id, { scheme: { enabled: true, notify: false, adjustment: { type: "PERCENT", bps: 100 } } });

  const first = await runAutoRateSync({ now: NOON_IST, fetchImpl: stubFetch(boardHtml()) });
  assert.equal(first.applied, 1);
  let rows = await GoldRate.find({ tenantId: tenant._id }).lean();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, AUTO_RATE_SOURCE);
  assert.equal(rows[0].effectiveDate, "2026-12-15");
  assert.equal(rows[0].branchId, null);
  assert.equal(rows[0].ratePerGramPaise, 1_184_225);
  assert.equal(rows[0].marketRatePerGramPaise, 1_172_500);

  await runAutoRateSync({ now: NOON_IST, fetchImpl: stubFetch(boardHtml()) });
  assert.equal(await GoldRate.countDocuments({ tenantId: tenant._id }), 1, "same board adds no row");

  const later = new Date(NOON_IST.getTime() + 30 * 60_000);
  await runAutoRateSync({ now: later, fetchImpl: stubFetch(boardHtml({ gold22: 11800 })) });
  rows = await GoldRate.find({ tenantId: tenant._id }).sort({ createdAt: 1 }).lean();
  assert.equal(rows.length, 2);
  assert.equal(rows[1].marketRatePerGramPaise, 1_180_000);
  assert.equal(rows[1].ratePerGramPaise, 1_191_800);
});

test("a rate staff entered today is never overwritten", async () => {
  const { tenant, user } = await seedTenantUser();
  await optIn(tenant._id, { scheme: { enabled: true, adjustment: { type: "NONE" } } });
  await GoldRate.create({
    _id: createId("grt"), tenantId: tenant._id, branchId: null, effectiveDate: "2026-12-15",
    ratePerGramPaise: 1_190_000, purity: "22K", enteredBy: user._id,
  });
  const result = await runAutoRateSync({ now: NOON_IST, fetchImpl: stubFetch(boardHtml()) });
  assert.equal(result.applied, 0);
  const rows = await GoldRate.find({ tenantId: tenant._id }).lean();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ratePerGramPaise, 1_190_000);
});

test("nothing is written while the board still shows yesterday", async () => {
  const { tenant } = await seedTenantUser();
  await optIn(tenant._id, { scheme: { enabled: true, adjustment: { type: "NONE" } } });
  const result = await runAutoRateSync({ now: NOON_IST, fetchImpl: stubFetch(boardHtml({ date: "14/12/2026" })) });
  assert.equal(result.skipped, "BOARD_NOT_TODAY");
  assert.equal(await GoldRate.countDocuments(), 0);
});

test("a board that jumps more than 10 percent in a day is treated as a misread", async () => {
  const { tenant } = await seedTenantUser();
  await optIn(tenant._id, { scheme: { enabled: true, adjustment: { type: "NONE" } } });
  await AiraGoldBoardReading.create({
    _id: createId("agr"), rateDate: "2026-12-14", gold22kRupees: 13500, fetchedAt: new Date("2026-12-14T06:30:00Z"),
  });
  const result = await runAutoRateSync({ now: NOON_IST, fetchImpl: stubFetch(boardHtml()) });
  assert.equal(result.skipped, "BOARD_MOVE_UNUSUAL");
  assert.equal(await GoldRate.countDocuments(), 0);
});

test("store rates update only for the chosen purities, and never 24K", async () => {
  const { tenant } = await seedTenantUser();
  await Tenant.updateOne({ _id: tenant._id }, { $set: { "subscription.planFeaturesSnapshot": { ecommerce: true } } });
  await optIn(tenant._id, { ecommerce: { enabled: true, purities: ["18K", "22K"], adjustment: { type: "PER_GRAM", paisePerGram: 5_000 } } });
  const result = await runAutoRateSync({ now: NOON_IST, fetchImpl: stubFetch(boardHtml()) });
  assert.equal(result.applied, 1);
  const rows = await EcommerceGoldRate.find({ tenantId: tenant._id }).lean();
  assert.deepEqual(rows.map((row) => row.purity).sort(), ["18K", "22K"]);
  const rate22 = rows.find((row) => row.purity === "22K");
  assert.equal(rate22.ratePerGramPaise, 1_177_500);
  assert.equal(rate22.marketRatePerGramPaise, 1_172_500);
  assert.equal(rate22.source, AUTO_RATE_SOURCE);
  assert.equal(rows.find((row) => row.purity === "18K").ratePerGramPaise, 964_500);
});

test("the customer push goes out only when the jeweller opted in to it", async () => {
  const today = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
  const [year, month, day] = today.split("-");
  const now = new Date(`${today}T12:00:00+05:30`);
  const html = boardHtml({ date: `${day}/${month}/${year}` });
  const quiet = await seedTenantUser();
  await optIn(quiet.tenant._id, { scheme: { enabled: true, notify: false, adjustment: { type: "NONE" } } });
  const loud = await seedTenantUser({ mobile: "+919888877700" });
  await optIn(loud.tenant._id, { scheme: { enabled: true, notify: true, adjustment: { type: "NONE" } } });
  await runAutoRateSync({ now, fetchImpl: stubFetch(html) });
  assert.equal(await EcommercePromotionCampaign.countDocuments({ tenantId: quiet.tenant._id }), 0);
  assert.equal(await EcommercePromotionCampaign.countDocuments({ tenantId: loud.tenant._id }), 1);
});

test("settings API saves a section, applies it and shows the board and source", async () => {
  setAutoRateFetchForTests(stubFetch(boardHtml()));
  const { user, tenant } = await seedTenantUser();
  const auth = { authorization: `Bearer ${bearerFor(user, [Permission.GOLD_RATE_READ, Permission.GOLD_RATE_WRITE])}` };
  const bad = await request(app)
    .put("/api/v1/admin/gold-rate/auto")
    .set({ ...auth, "x-idempotency-key": "auto-rates-bad" })
    .send({ enabled: true, notify: false, adjustment: { type: "PERCENT" } });
  assert.equal(bad.status, 400);
  assert.notEqual(bad.body.error.code, "IDEMPOTENCY_KEY_REQUIRED");
  const saved = await request(app)
    .put("/api/v1/admin/gold-rate/auto")
    .set({ ...auth, "x-idempotency-key": "auto-rates-ok" })
    .send({ enabled: true, notify: false, adjustment: { type: "NONE" } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.data.settings.scheme.enabled, true);
  const stored = await Tenant.findById(tenant._id).select("settings").lean();
  assert.equal(stored.settings.autoRates.scheme.enabled, true);
  const read = await request(app).get("/api/v1/admin/gold-rate/auto").set(auth);
  assert.equal(read.status, 200);
  assert.ok("board" in read.body.data && "preview" in read.body.data && "lastAuto" in read.body.data);
  const noWrite = await request(app)
    .put("/api/v1/admin/gold-rate/auto")
    .set({ authorization: `Bearer ${bearerFor(user, [Permission.GOLD_RATE_READ])}`, "x-idempotency-key": "auto-rates-nowrite" })
    .send({ enabled: false, notify: false, adjustment: { type: "NONE" } });
  assert.equal(noWrite.status, 403);
});
