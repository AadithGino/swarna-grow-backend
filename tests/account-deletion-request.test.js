import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createApp } from "../src/app.js";
import { GrievanceCategory, GrievancePriority, GrievanceStatus } from "../src/constants/enums.js";
import { Grievance } from "../src/models/index.js";
import { createId } from "../src/lib/ids.js";
import { bearerFor, resetTestDb, seedCustomer, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";
import { customerToken } from "./helpers/ecommerce-payment-test-flow.js";

let app;
function getApp() {
  if (!app) app = createApp();
  return app;
}

test.before(async () => {
  await startTestDb();
});
test.after(async () => {
  await stopTestDb();
});
test.beforeEach(async () => {
  await resetTestDb();
});

test("account deletion request creates high-priority grievance for admin", async () => {
  const { tenant, branch, user } = await seedTenantUser();
  const customer = await seedCustomer({ tenantId: tenant._id, branchId: branch._id });
  const token = await customerToken({ tenant, branch, customer });

  const res = await request(getApp())
    .post("/api/v1/app/account/deletion-request")
    .set("authorization", `Bearer ${token}`)
    .set("x-idempotency-key", createId("idem"))
    .send({ confirm: true, reason: "Moving abroad" });

  assert.equal(res.status, 201);
  assert.equal(res.body.data.category, GrievanceCategory.ACCOUNT_DELETION);
  assert.equal(res.body.data.alreadyRequested, false);
  assert.match(res.body.data.ticketNumber, /^SG-/);

  const row = await Grievance.findById(res.body.data.grievanceId).lean();
  assert.equal(row.category, GrievanceCategory.ACCOUNT_DELETION);
  assert.equal(row.priority, GrievancePriority.HIGH);
  assert.equal(row.status, GrievanceStatus.OPEN);
  assert.ok(row.description.includes("Moving abroad"));

  const admin = await request(getApp())
    .get("/api/v1/admin/grievances?category=ACCOUNT_DELETION")
    .set("authorization", `Bearer ${bearerFor(user)}`);
  assert.equal(admin.status, 200);
  assert.ok(admin.body.data.some((g) => g.id === row._id || g._id === row._id));
});

test("account deletion request is idempotent while ticket is open", async () => {
  const { tenant, branch, user } = await seedTenantUser();
  const customer = await seedCustomer({ tenantId: tenant._id, branchId: branch._id });
  const token = await customerToken({ tenant, branch, customer });

  const first = await request(getApp())
    .post("/api/v1/app/account/deletion-request")
    .set("authorization", `Bearer ${token}`)
    .set("x-idempotency-key", createId("idem"))
    .send({ confirm: true });

  const second = await request(getApp())
    .post("/api/v1/app/account/deletion-request")
    .set("authorization", `Bearer ${token}`)
    .set("x-idempotency-key", createId("idem"))
    .send({ confirm: true });

  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.equal(second.body.data.grievanceId, first.body.data.grievanceId);
  assert.equal(second.body.data.alreadyRequested, true);

  const count = await Grievance.countDocuments({
    tenantId: tenant._id,
    customerId: customer._id,
    category: GrievanceCategory.ACCOUNT_DELETION,
  });
  assert.equal(count, 1);
});

test("GET account deletion status returns active ticket", async () => {
  const { tenant, branch, user } = await seedTenantUser();
  const customer = await seedCustomer({ tenantId: tenant._id, branchId: branch._id });
  const token = await customerToken({ tenant, branch, customer });

  const empty = await request(getApp())
    .get("/api/v1/app/account/deletion-request")
    .set("authorization", `Bearer ${token}`);
  assert.equal(empty.status, 200);
  assert.equal(empty.body.data.active, null);

  await request(getApp())
    .post("/api/v1/app/account/deletion-request")
    .set("authorization", `Bearer ${token}`)
    .set("x-idempotency-key", createId("idem"))
    .send({ confirm: true });

  const active = await request(getApp())
    .get("/api/v1/app/account/deletion-request")
    .set("authorization", `Bearer ${token}`);
  assert.ok(active.body.data.active?.ticketNumber);
});

test("account deletion requires confirm true", async () => {
  const { tenant, branch, user } = await seedTenantUser();
  const customer = await seedCustomer({ tenantId: tenant._id, branchId: branch._id });
  const token = await customerToken({ tenant, branch, customer });

  const res = await request(getApp())
    .post("/api/v1/app/account/deletion-request")
    .set("authorization", `Bearer ${token}`)
    .send({ confirm: false });
  assert.equal(res.status, 400);
});