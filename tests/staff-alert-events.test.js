import test from "node:test";
import assert from "node:assert/strict";
import { StaffNotification } from "../src/models/index.js";
import { flushStaffNotifications } from "../src/services/staff-notifications/staff-notification.service.js";
import {
  alertAiraSellQuote,
  alertDigitalMetalSell,
  alertGoldLeaseStarted,
} from "../src/services/staff-notifications/staff-alerts.js";
import { resetTestDb, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";

test.before(async () => { await startTestDb(); });
test.after(async () => { await stopTestDb(); });
test.beforeEach(async () => { await resetTestDb(); });

test("app sell, lease and Aira quote alerts are saved, and counter cash is not", async () => {
  const { tenant, branch } = await seedTenantUser();
  alertDigitalMetalSell({
    _id: "dmso_counter", tenantId: tenant._id, customerId: "cus_x", branchId: branch._id,
    assisted: { channel: "COUNTER" }, payoutMethod: "CASH", metal: "GOLD", quantityUg: 1_000_000, settlementPaise: 100000,
  });
  alertGoldLeaseStarted({
    _id: "gl_admin", tenantId: tenant._id, customerId: "cus_x", channel: "ADMIN",
    leaseNumber: "GL-000001", quantityUg: 1_000_000, maturityDate: "2027-01-01",
  });
  alertAiraSellQuote({
    _id: "asq_live", tenantId: tenant._id, mobile: "9876543210", gramsMilli: 2500, payoutPaise: 2843312,
  });
  alertDigitalMetalSell({
    _id: "dmso_app", tenantId: tenant._id, customerId: "cus_missing", branchId: branch._id,
    metal: "GOLD", quantityUg: 2_500_000, settlementPaise: 200000,
  });
  alertGoldLeaseStarted({
    _id: "gl_app", tenantId: tenant._id, customerId: "cus_missing", branchId: branch._id, channel: "CUSTOMER_APP",
    leaseNumber: "GL-000002", quantityUg: 5_000_000, maturityDate: "2027-06-01",
  });
  await flushStaffNotifications();
  const rows = await StaffNotification.find({ tenantId: tenant._id }).select("type title").lean();
  assert.deepEqual(rows.map((row) => row.type).sort(), ["AIRA_SELL_QUOTE", "DIGITAL_METAL_SELL", "GOLD_LEASE_STARTED"]);
  assert.match(rows.find((row) => row.type === "AIRA_SELL_QUOTE").title, /2\.5 g/);
});
