import test from "node:test";
import assert from "node:assert/strict";
import { parseNebulaGoldPrice, canonicalNebulaCity } from "../src/lib/nebula-metals.js";
import { intervalDue } from "../src/lib/auto-rates.js";
import {
  DigitalMetalRateVersion,
  EcommerceGoldRate,
  GoldRate,
  Tenant,
} from "../src/models/index.js";
import {
  runAutoRateSync,
  runNebulaRateSync,
  setAutoRateFetchForTests,
  setNebulaFetchForTests,
} from "../src/services/auto-rates.service.js";
import { resetTestDb, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";
import { createId } from "../src/lib/ids.js";

const NOON_IST = new Date("2026-12-15T06:30:00Z");

function goldPayload({ city = "Ernakulam", gold24 = 12540, gold22 = 11495, gold18 = 9405, date = "2026-12-15" } = {}) {
  return {
    success: true,
    date,
    level: "retail",
    rate: "live",
    city,
    timestamp: "2026-12-15T06:30:00.000Z",
    prices: {
      gold24k: { basePricePerGram: gold24, pricePerGram: gold24 + 376 },
      gold22k: { basePricePerGram: gold22, pricePerGram: gold22 + 345 },
      gold18k: { basePricePerGram: gold18, pricePerGram: gold18 + 282 },
    },
    metadata: {
      confidence: "high",
      last_verified_against_market: Date.parse("2026-12-15T06:30:00.000Z"),
      source_details: { engine: { rate_type: "live", stale: false } },
    },
  };
}

function stubNebula(payload = goldPayload()) {
  return async (url) => {
    if (String(url).includes("/metals/cities")) {
      return { ok: true, status: 200, json: async () => ({ count: 2, cities: ["Ernakulam", "Thrissur"] }) };
    }
    return { ok: true, status: 200, json: async () => payload };
  };
}

function boardHtml() {
  return `<h3>Today's Rate (15/12/2026)</h3><li>22K916 (1gm) - ₹ 11725</li><li>18K750 (1gm) - ₹ 9595</li>`;
}

test.before(async () => { await startTestDb(); });
test.after(async () => {
  setAutoRateFetchForTests(null);
  setNebulaFetchForTests(null);
  await stopTestDb();
});
test.beforeEach(async () => {
  await resetTestDb();
  setNebulaFetchForTests(stubNebula());
});

test("Nebula parser keeps the pre-GST gram rate and maps Kochi to Ernakulam", () => {
  const parsed = parseNebulaGoldPrice(goldPayload());
  assert.equal(parsed.gold22kRupees, 11495);
  assert.equal(parsed.gold24kRupees, 12540);
  assert.equal(parsed.gold22kInclGstRupees, 11840);
  assert.equal(canonicalNebulaCity("Kochi"), "Ernakulam");
  assert.equal(intervalDue("HOURLY", new Date("2026-12-15T06:00:00Z"), new Date("2026-12-15T06:30:00Z")), false);
  assert.equal(intervalDue("HOURLY", new Date("2026-12-15T05:00:00Z"), new Date("2026-12-15T06:30:00Z")), true);
  assert.equal(intervalDue("DAILY", new Date("2026-12-15T04:00:00Z"), new Date("2026-12-15T10:00:00Z")), false);
});

test("AKGSMA sync ignores a tenant that follows Nebula", async () => {
  const { tenant } = await seedTenantUser();
  await Tenant.updateOne(
    { _id: tenant._id },
    { $set: { "settings.autoRates": { city: "Ernakulam", scheme: { enabled: true, source: "NEBULA", adjustment: { type: "NONE" } } } } },
  );
  const result = await runAutoRateSync({
    now: NOON_IST,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => boardHtml() }),
  });
  assert.equal(result.checked, 0);
  assert.equal(await GoldRate.countDocuments(), 0);
});

test("Nebula scheme and store rates use the chosen city pre-GST price, including 24K", async () => {
  const { tenant } = await seedTenantUser();
  await Tenant.updateOne(
    { _id: tenant._id },
    {
      $set: {
        "subscription.planFeaturesSnapshot": { ecommerce: true },
        "settings.autoRates": {
          city: "Ernakulam",
          scheme: { enabled: true, source: "NEBULA", interval: "EVERY_10_MIN", adjustment: { type: "NONE" } },
          ecommerce: {
            enabled: true,
            source: "NEBULA",
            interval: "EVERY_10_MIN",
            purities: ["18K", "22K", "24K"],
            adjustment: { type: "PER_GRAM", paisePerGram: 5_000 },
          },
        },
      },
    },
  );
  const result = await runNebulaRateSync({ now: NOON_IST, fetchImpl: stubNebula() });
  assert.equal(result.applied, 1);
  const scheme = await GoldRate.findOne({ tenantId: tenant._id }).lean();
  assert.equal(scheme.source, "NEBULA_AUTO");
  assert.equal(scheme.ratePerGramPaise, 1_149_500);
  assert.equal(scheme.marketRatePerGramPaise, 1_149_500);
  const store = await EcommerceGoldRate.find({ tenantId: tenant._id }).lean();
  assert.deepEqual(store.map((row) => row.purity).sort(), ["18K", "22K", "24K"]);
  assert.equal(store.find((row) => row.purity === "24K").ratePerGramPaise, 1_259_000);
  assert.equal(store.find((row) => row.purity === "24K").source, "NEBULA_AUTO");
});

test("digital metals gold buy and sell follow Nebula 24K and keep a manual rate from today", async () => {
  const { tenant, user } = await seedTenantUser();
  await Tenant.updateOne(
    { _id: tenant._id },
    {
      $set: {
        "subscription.planFeaturesSnapshot.digitalMetals": true,
        "operations.digitalMetalsEnabled": true,
        "settings.autoRates.city": "Ernakulam",
        "settings.autoRates.digitalMetals": {
          enabled: true,
          interval: "EVERY_10_MIN",
          buyAdjustment: { type: "PER_GRAM", paisePerGram: 2_000 },
          sellAdjustment: { type: "PER_GRAM", paisePerGram: -3_000 },
        },
      },
    },
  );
  const first = await runNebulaRateSync({ now: NOON_IST, fetchImpl: stubNebula() });
  assert.equal(first.applied, 1);
  const auto = await DigitalMetalRateVersion.findOne({ tenantId: tenant._id }).lean();
  assert.equal(auto.source, "NEBULA_AUTO");
  assert.equal(auto.customerBuyRatePerGramPaise, 1_256_000);
  assert.equal(auto.customerSellRatePerGramPaise, 1_251_000);

  await DigitalMetalRateVersion.create({
    _id: createId("dmrv"),
    tenantId: tenant._id,
    metal: "GOLD",
    finenessPpm: 999_000,
    customerBuyRatePerGramPaise: 1_300_000,
    customerSellRatePerGramPaise: 1_280_000,
    effectiveAt: NOON_IST,
    publishedAt: NOON_IST,
    sequence: 2,
    source: "MANUAL",
    enteredBy: user._id,
  });
  const later = new Date(NOON_IST.getTime() + 15 * 60_000);
  setNebulaFetchForTests(stubNebula(goldPayload({ gold24: 12600 })));
  await runNebulaRateSync({ now: later, fetchImpl: stubNebula(goldPayload({ gold24: 12600 })) });
  const rows = await DigitalMetalRateVersion.find({ tenantId: tenant._id }).sort({ sequence: 1 }).lean();
  assert.equal(rows.length, 2);
  assert.equal(rows[1].customerBuyRatePerGramPaise, 1_300_000);
});

test("a Nebula hourly interval waits before writing the next automatic rate", async () => {
  const { tenant } = await seedTenantUser();
  await Tenant.updateOne(
    { _id: tenant._id },
    { $set: { "settings.autoRates.scheme": { enabled: true, source: "NEBULA", interval: "HOURLY", adjustment: { type: "NONE" } } } },
  );
  await runNebulaRateSync({ now: NOON_IST, fetchImpl: stubNebula() });
  assert.equal(await GoldRate.countDocuments({ tenantId: tenant._id }), 1);
  const soon = new Date(NOON_IST.getTime() + 20 * 60_000);
  await runNebulaRateSync({ now: soon, fetchImpl: stubNebula(goldPayload({ gold22: 11520 })) });
  assert.equal(await GoldRate.countDocuments({ tenantId: tenant._id }), 1);
  const hourLater = new Date(NOON_IST.getTime() + 61 * 60_000);
  await runNebulaRateSync({ now: hourLater, fetchImpl: stubNebula(goldPayload({ gold22: 11520 })) });
  const rows = await GoldRate.find({ tenantId: tenant._id }).sort({ createdAt: 1 }).lean();
  assert.equal(rows.length, 2);
  assert.equal(rows[1].ratePerGramPaise, 1_152_000);
});
