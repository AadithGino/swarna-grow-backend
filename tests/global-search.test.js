import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createApp } from "../src/app.js";
import { Customer, Payment, Scheme, Session, User } from "../src/models/index.js";
import { ROLE_PERMISSIONS } from "../src/constants/permissions.js";
import { createId } from "../src/lib/ids.js";
import { NET_COLLECTION_PAYMENT_STATUSES } from "../src/lib/payment-net-aggregation.js";
import { bearerFor, resetTestDb, seedBranch, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";

const app = createApp();

test.before(async () => { await startTestDb(); });
test.after(async () => { await stopTestDb(); });
test.beforeEach(async () => { await resetTestDb(); });

const PEOPLE = [
  ["Anjali Nair", "+91 98470 12345", "CUS-10482"],
  ["Sreedevi B", "+91 96568 56789", "CUS-10490"],
  ["Muhammed G", "+91 99950 45678", "CUS-10501"],
  ["Ramesh S", "+91 98956 23456", "CUS-10511"],
  ["Priya Pillai", "+91 94460 34567", "CUS-10520"],
  ["Thomas Kurian", "+91 94470 11111", "CUS-10530"],
  ["Madhu K", "+91 94470 22222", "CUS-10540"],
];

async function seed() {
  const { tenant, branch, user } = await seedTenantUser();
  const ids = {};
  for (const [name, mobile, customerNumber] of PEOPLE) {
    const row = await Customer.create({ _id: createId("customer"), tenantId: tenant._id, branchId: branch._id, name, mobile, customerNumber });
    ids[name] = row._id;
  }
  // Search only reads these fields, so minimal raw rows are enough.
  await Scheme.collection.insertOne({ _id: createId("scheme"), tenantId: tenant._id, branchId: branch._id, customerId: ids["Ramesh S"], enrollmentNumber: "ENR-24074", status: "ACTIVE", planSnapshot: { name: "Sampoorna Flexible" } });
  await Payment.collection.insertOne({ _id: createId("payment"), tenantId: tenant._id, branchId: branch._id, customerId: ids["Anjali Nair"], receiptNumber: "RCP-2609-0184", status: NET_COLLECTION_PAYMENT_STATUSES[0], amountPaise: 300000, paidAt: new Date() });
  return { tenant, branch, user, ids, token: bearerFor(user) };
}

async function search(token, q) {
  const res = await request(app).get("/api/v1/admin/search").query({ q }).set("authorization", `Bearer ${token}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const body = res.body.data ?? res.body;
  const group = (kind) => (body.groups ?? []).find((g) => g.kind === kind)?.items ?? [];
  return { body, customers: group("CUSTOMER").map((i) => i.title), enrollments: group("ENROLLMENT").map((i) => i.title), receipts: group("RECEIPT").map((i) => i.title) };
}

test("customer names: spelling mistakes, sound-alikes, word order and partial words", async () => {
  const { token } = await seed();
  const cases = {
    anjali: "Anjali Nair",
    anjli: "Anjali Nair", // missing letter
    anjaly: "Anjali Nair", // y for i
    angali: "Anjali Nair", // wrong letter
    ajnali: "Anjali Nair", // swapped letters
    "nair anjali": "Anjali Nair", // any order
    anjalinair: "Anjali Nair", // no space
    jali: "Anjali Nair", // middle of a word
    shridevi: "Sreedevi B", // sounds the same
    sridevi: "Sreedevi B",
    mohammad: "Muhammed G",
    rmesh: "Ramesh S",
    "priya pilai": "Priya Pillai",
    tomas: "Thomas Kurian",
  };
  for (const [q, expected] of Object.entries(cases)) {
    const { customers } = await search(token, q);
    assert.equal(customers[0], expected, `"${q}" should find ${expected} first, got ${JSON.stringify(customers)}`);
  }
});

test("best match first, and unrelated names stay out", async () => {
  const { token } = await seed();
  const madhu = await search(token, "madhu");
  assert.deepEqual(madhu.customers, ["Madhu K"], "Madhu must not drag in Muhammed");
  const none = await search(token, "zebra");
  assert.deepEqual(none.customers, []);
  const exact = await search(token, "ramesh");
  assert.equal(exact.body.suggestion, undefined, "no 'did you mean' on an exact hit");
  const typo = await search(token, "anjly");
  assert.equal(typo.body.suggestion, "Anjali Nair");
});

test("phone digits, customer numbers and reference numbers with or without dashes", async () => {
  const { token } = await seed();
  assert.equal((await search(token, "12345")).customers[0], "Anjali Nair");
  assert.equal((await search(token, "98470 12345")).customers[0], "Anjali Nair");
  assert.equal((await search(token, "cus10482")).customers[0], "Anjali Nair");
  assert.deepEqual((await search(token, "enr24074")).enrollments, ["ENR-24074"]);
  assert.deepEqual((await search(token, "24074")).enrollments, ["ENR-24074"]);
  assert.deepEqual((await search(token, "ENR-24047")).enrollments, ["ENR-24074"], "one swapped digit still finds it");
  assert.deepEqual((await search(token, "rcp26090184")).receipts, ["RCP-2609-0184"]);
  // A customer's records come along with them.
  const ramesh = await search(token, "ramseh");
  assert.equal(ramesh.customers[0], "Ramesh S");
  assert.deepEqual(ramesh.enrollments, ["ENR-24074"]);
});

test("search keys stay correct when a customer is renamed, and other jewellers never show up", async () => {
  const { token, ids, tenant } = await seed();
  await Customer.updateOne({ _id: ids["Madhu K"] }, { $set: { name: "Lakshmi Menon" } });
  assert.deepEqual((await search(token, "lakshmy")).customers, ["Lakshmi Menon"]);
  assert.deepEqual((await search(token, "madhu")).customers, []);
  const doc = await Customer.findById(ids["Thomas Kurian"]);
  doc.name = "Thomas Varghese";
  await doc.save();
  assert.equal((await search(token, "vargese")).customers[0], "Thomas Varghese");

  const other = await seedTenantUser({ mobile: "+919800000999" });
  assert.notEqual(other.tenant._id, tenant._id);
  await Customer.create({ _id: createId("customer"), tenantId: other.tenant._id, branchId: other.branch._id, name: "Anjali Other", mobile: "+91 90000 00001", customerNumber: "X-1" });
  assert.ok(!(await search(token, "anjali")).customers.includes("Anjali Other"));
});

test("customers saved before this change (no search keys yet) are still found", async () => {
  const { token, tenant, branch } = await seed();
  await Customer.collection.insertOne({ _id: createId("customer"), tenantId: tenant._id, branchId: branch._id, name: "Old Record", mobile: "+91 90000 12121", customerNumber: "CUS-1" });
  assert.equal((await search(token, "old")).customers[0], "Old Record");
  // Bulk inserts (demo setup, imports) get keys too.
  await Customer.insertMany([{ _id: createId("customer"), tenantId: tenant._id, branchId: branch._id, name: "Bulk Lakshmi", mobile: "+91 90000 34343", customerNumber: "CUS-3" }]);
  assert.equal((await search(token, "laksmi")).customers[0], "Bulk Lakshmi");
});

test("branch staff only find their branch's customers", async () => {
  const { tenant, branch } = await seed();
  const second = await seedBranch({ tenantId: tenant._id });
  await Customer.create({ _id: createId("customer"), tenantId: tenant._id, branchId: second._id, name: "Anjana Second", mobile: "+91 90000 77777", customerNumber: "CUS-2" });
  const managerUser = await User.create({
    _id: createId("user"), type: "TENANT_USER", tenantId: tenant._id, branchId: branch._id, role: "BRANCH_MANAGER",
    name: "Manager", mobile: "+919111111111", status: "ACTIVE", permissions: ROLE_PERMISSIONS.BRANCH_MANAGER,
  });
  const session = await Session.create({
    _id: createId("session"), userId: managerUser._id, tenantId: tenant._id, deviceId: "test-device",
    familyId: createId("family"), refreshTokenHash: createId("refresh"), platform: "web", expiresAt: new Date(Date.now() + 86_400_000),
  });
  managerUser.$locals.testSessionId = session._id;
  const res = await search(bearerFor(managerUser), "anjana");
  assert.ok(!res.customers.includes("Anjana Second"), JSON.stringify(res.customers));
  assert.equal(res.customers[0], "Anjali Nair", "own branch still found (close spelling)");
});

test("the Customers page search forgives spelling mistakes and phone numbers with spaces", async () => {
  const { token } = await seed();
  const list = async (q) => {
    const res = await request(app).get("/api/v1/admin/customers").query({ q }).set("authorization", `Bearer ${token}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return (res.body.data ?? []).map((row) => row.name);
  };
  assert.deepEqual(await list("anjly"), ["Anjali Nair"]);
  assert.deepEqual(await list("shridevi"), ["Sreedevi B"]);
  assert.deepEqual(await list("98470 12345"), ["Anjali Nair"]);
  assert.deepEqual(await list("madhu"), ["Madhu K"]);
  assert.deepEqual(await list("zebra"), []);
  // Paging still works through a typo search.
  const first = await request(app).get("/api/v1/admin/customers").query({ q: "a", limit: 2 }).set("authorization", `Bearer ${token}`);
  assert.equal(first.status, 200);
  if (first.body.meta?.nextCursor) {
    const next = await request(app).get("/api/v1/admin/customers").query({ q: "a", limit: 2, cursor: first.body.meta.nextCursor }).set("authorization", `Bearer ${token}`);
    assert.equal(next.status, 200, JSON.stringify(next.body));
  }
  const paged = await request(app).get("/api/v1/admin/customers").query({ q: "pilai", limit: 1 }).set("authorization", `Bearer ${token}`);
  assert.equal(paged.status, 200);
  assert.deepEqual(paged.body.data.map((row) => row.name), ["Priya Pillai"]);
});
