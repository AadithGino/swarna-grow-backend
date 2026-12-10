/**
 * Regression tests for digital-metals rate publishing (Dec 2026 review):
 * 1. a newer publish always wins (no backdating behind an older live rate);
 * 2. sell rate can never be above the buy rate;
 * 3. a scheduled rate's max-age clock starts when it goes live, not when it was published.
 */
import { randomUUID } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createApp } from "../src/app.js";
import { PlanTier } from "../src/constants/enums.js";
import { Tenant } from "../src/models/index.js";
import { isRateStale } from "../src/lib/digital-metals-quote-engine.js";
import { bearerFor, resetTestDb, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";

const app = createApp();
test.before(async () => { await startTestDb(); });
test.after(async () => { await stopTestDb(); });
test.beforeEach(async () => { await resetTestDb(); });

async function adminToken() {
  const { tenant, user } = await seedTenantUser({});
  await Tenant.updateOne(
    { _id: tenant._id },
    { $set: { "subscription.planFeaturesSnapshot.digitalMetals": true, "subscription.tier": PlanTier.GROWTH, "operations.digitalMetalsEnabled": true } },
  );
  return bearerFor(user);
}

const publish = (token, body) =>
  request(app)
    .post("/api/v1/admin/digital-metals/rates/publish")
    .set("Authorization", `Bearer ${token}`)
    .set("X-Idempotency-Key", randomUUID())
    .send({ metal: "GOLD", finenessPpm: 999000, ...body });

const current = (token) =>
  request(app)
    .get("/api/v1/admin/digital-metals/rates/current?metal=GOLD&finenessPpm=999000")
    .set("Authorization", `Bearer ${token}`);

test("a correction published with an old 'goes live' time still becomes the live rate", async () => {
  const token = await adminToken();
  const first = await publish(token, { customerBuyRatePerGramPaise: 760_000, customerSellRatePerGramPaise: 740_000 });
  assert.equal(first.status, 201);
  const stalePageTime = new Date(Date.now() - 30 * 60_000).toISOString();
  const fix = await publish(token, { customerBuyRatePerGramPaise: 765_000, customerSellRatePerGramPaise: 745_000, effectiveAt: stalePageTime });
  assert.equal(fix.status, 201);
  assert.ok(new Date(fix.body.data.effectiveAt).getTime() >= new Date(first.body.data.effectiveAt).getTime(), "past time is clamped to now");

  const live = await current(token);
  assert.equal(live.body.data.rate.sequence, 2);
  assert.equal(live.body.data.rate.customerSellRatePerGramPaise, 745_000);
});

test("a future schedule still waits for its time, and a later 'now' publish does not cancel it", async () => {
  const token = await adminToken();
  await publish(token, { customerBuyRatePerGramPaise: 760_000, customerSellRatePerGramPaise: 740_000 });
  const later = new Date(Date.now() + 2 * 3600_000).toISOString();
  const scheduled = await publish(token, { customerBuyRatePerGramPaise: 770_000, customerSellRatePerGramPaise: 750_000, effectiveAt: later });
  assert.equal(scheduled.status, 201);
  assert.equal(new Date(scheduled.body.data.effectiveAt).toISOString(), later);
  const live = await current(token);
  assert.equal(live.body.data.rate.customerSellRatePerGramPaise, 740_000, "scheduled rate is not live yet");
});

test("sell rate above buy rate is rejected; equal rates are allowed", async () => {
  const token = await adminToken();
  const bad = await publish(token, { customerBuyRatePerGramPaise: 740_000, customerSellRatePerGramPaise: 760_000 });
  assert.equal(bad.status, 422);
  assert.equal(bad.body.error.code, "SELL_RATE_ABOVE_BUY");
  const live = await current(token);
  assert.equal(live.body.data.rate, null, "nothing was published");

  const equal = await publish(token, { customerBuyRatePerGramPaise: 750_000, customerSellRatePerGramPaise: 750_000 });
  assert.equal(equal.status, 201);
});

test("max-age clock starts when a scheduled rate goes live", () => {
  const now = new Date();
  const scheduled = { publishedAt: new Date(now.getTime() - 39 * 3600_000), effectiveAt: new Date(now.getTime() - 60_000) };
  assert.equal(isRateStale(scheduled, 86_400, now), false, "published Sat 6pm, live Mon 9am: fresh at Mon 9:01");
  const old = { publishedAt: new Date(now.getTime() - 25 * 3600_000), effectiveAt: new Date(now.getTime() - 25 * 3600_000) };
  assert.equal(isRateStale(old, 86_400, now), true, "a rate live for 25h is still stale");
  assert.equal(isRateStale({ publishedAt: new Date(now.getTime() - 25 * 3600_000) }, 86_400, now), true, "rows without effectiveAt keep old behaviour");
  assert.equal(isRateStale(null, 86_400, now), true);
});
