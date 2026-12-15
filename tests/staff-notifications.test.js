import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import request from "supertest";
import { io as connect } from "socket.io-client";
import { createApp } from "../src/app.js";
import { Session, StaffNotification, User } from "../src/models/index.js";
import { createId } from "../src/lib/ids.js";
import { attachCustomerSocket, getCustomerIo } from "../src/realtime/customer-socket.js";
import { _resetStaffSocket, attachStaffSocket } from "../src/realtime/staff-socket.js";
import { flushStaffNotifications, notifyStaff, staffCanSee } from "../src/services/staff-notifications/staff-notification.service.js";
import { bearerFor, resetTestDb, seedBranch, seedCustomer, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";
import { customerToken } from "./helpers/ecommerce-payment-test-flow.js";

const app = createApp();
let server;
let port;

test.before(async () => {
  await startTestDb();
  server = createServer(app);
  const io = attachCustomerSocket(server);
  await attachStaffSocket(io);
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
});
test.after(async () => {
  getCustomerIo()?.close();
  _resetStaffSocket();
  await new Promise((resolve) => server.close(resolve));
  await stopTestDb();
});
test.beforeEach(async () => { await resetTestDb(); });

async function staffToken(user) {
  const session = await Session.create({
    _id: createId("session"),
    userId: user._id,
    tenantId: user.tenantId,
    deviceId: "test-device",
    familyId: createId("family"),
    refreshTokenHash: createId("refresh"),
    platform: "web",
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  user.$locals = { ...(user.$locals ?? {}), testSessionId: session._id };
  return bearerFor(user);
}

async function seedStaff(tenant, branch, role, mobile) {
  const user = await User.create({
    _id: createId("user"),
    type: "TENANT_USER",
    tenantId: tenant._id,
    branchId: branch._id,
    role,
    name: `${role} user`,
    mobile,
    status: "ACTIVE",
    permissions: [],
  });
  return staffToken(user);
}

function listen(token) {
  return new Promise((resolve, reject) => {
    const socket = connect(`http://127.0.0.1:${port}/staff`, { path: "/realtime", auth: { token }, transports: ["websocket"], reconnection: false });
    const received = [];
    socket.on("notification.new", (payload) => received.push(payload));
    socket.on("connect", () => resolve({ socket, received }));
    socket.on("connect_error", (err) => reject(err));
  });
}

const waitFor = async (check, ms = 3000) => {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return check();
};

test("a customer's new support ticket reaches staff live and in the bell", async () => {
  const { tenant, branch, user } = await seedTenantUser();
  const owner = await staffToken(user);
  const customer = await seedCustomer({ tenantId: tenant._id, branchId: branch._id, name: "Anjali Nair" });
  const { socket, received } = await listen(owner);
  try {
    const custToken = await customerToken({ tenant, branch, customer });
    const created = await request(app)
      .post("/api/v1/app/grievances")
      .set("authorization", `Bearer ${custToken}`)
      .set("x-idempotency-key", createId("grv"))
      .send({ category: "OTHER", subject: "Payment not showing", description: "I paid yesterday but it is not showing." });
    assert.equal(created.status, 201);
    await flushStaffNotifications();
    assert.ok(await waitFor(() => received.length === 1), "socket alert arrives");
    assert.equal(received[0].type, "SUPPORT_TICKET_NEW");
    assert.match(received[0].title, /New support ticket from Anjali Nair/);
    assert.match(received[0].link, /^\/support\?ticket=/);

    const list = await request(app).get("/api/v1/admin/notifications").set("authorization", `Bearer ${owner}`);
    assert.equal(list.status, 200);
    assert.equal(list.body.data.length, 1);
    assert.equal(list.body.meta.unread, 1);
    assert.equal(list.body.data[0].read, false);

    const read = await request(app).post(`/api/v1/admin/notifications/${list.body.data[0].id}/read`).set("authorization", `Bearer ${owner}`).send({});
    assert.equal(read.status, 200);
    assert.equal(read.body.data.read, true);
    const after = await request(app).get("/api/v1/admin/notifications").set("authorization", `Bearer ${owner}`);
    assert.equal(after.body.meta.unread, 0);
  } finally {
    socket.close();
  }
});

test("staff only get alerts they're allowed to see: right permission, right branch", async () => {
  const { tenant, branch, user } = await seedTenantUser();
  const other = await seedBranch({ tenantId: tenant._id, code: "KOT", name: "Kothamangalam" });
  const owner = await staffToken(user);
  const sameBranchStaff = await seedStaff(tenant, branch, "BRANCH_STAFF", "+919000000001");
  const otherBranchStaff = await seedStaff(tenant, other, "BRANCH_STAFF", "+919000000002");
  const collector = await seedStaff(tenant, branch, "COLLECTION_AGENT", "+919000000003");
  const sockets = await Promise.all([owner, sameBranchStaff, otherBranchStaff, collector].map(listen));
  try {
    await notifyStaff({
      tenantId: tenant._id, branchId: branch._id, type: "SUPPORT_TICKET_NEW", title: "New ticket",
      permission: "grievance.read", dedupeKey: "t1",
    }, { wait: true });
    await waitFor(() => sockets[0].received.length === 1 && sockets[1].received.length === 1);
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(sockets.map((s) => s.received.length), [1, 1, 0, 0]);

    const lists = await Promise.all([owner, sameBranchStaff, otherBranchStaff, collector].map((t) =>
      request(app).get("/api/v1/admin/notifications").set("authorization", `Bearer ${t}`)));
    assert.deepEqual(lists.map((r) => r.body.data?.length ?? r.status), [1, 1, 0, 0]);

    // The same event never notifies twice.
    await notifyStaff({ tenantId: tenant._id, branchId: branch._id, type: "SUPPORT_TICKET_NEW", title: "New ticket", permission: "grievance.read", dedupeKey: "t1" }, { wait: true });
    assert.equal(await StaffNotification.countDocuments({ tenantId: tenant._id }), 1);

    const all = await request(app).post("/api/v1/admin/notifications/read-all").set("authorization", `Bearer ${sameBranchStaff}`).send({});
    assert.equal(all.body.data.updated, 1);
    const ownerList = await request(app).get("/api/v1/admin/notifications").set("authorization", `Bearer ${owner}`);
    assert.equal(ownerList.body.meta.unread, 1, "read state is per staff member");
  } finally {
    for (const s of sockets) s.socket.close();
  }
});

test("app payments and requests reach the admin bell, and counter cash does not", async () => {
  const { tenant, branch, user } = await seedTenantUser();
  const owner = await staffToken(user);
  const { socket, received } = await listen(owner);
  try {
    const { alertDigitalMetalSell, alertGoldLeaseStarted, alertAiraSellQuote } = await import("../src/services/staff-notifications/staff-alerts.js");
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
    await flushStaffNotifications();
    assert.ok(await waitFor(() => received.length === 2), "socket alerts arrive");
    assert.deepEqual(received.map((row) => row.type).sort(), ["AIRA_SELL_QUOTE", "DIGITAL_METAL_SELL"]);
    assert.equal(await StaffNotification.countDocuments({ tenantId: tenant._id }), 2);
  } finally {
    socket.close();
  }
});

test("the staff channel refuses customers and missing tokens", async () => {
  const { tenant, branch } = await seedTenantUser();
  const customer = await seedCustomer({ tenantId: tenant._id, branchId: branch._id });
  const custToken = await customerToken({ tenant, branch, customer });
  await assert.rejects(listen(custToken), /UNAUTHENTICATED|FORBIDDEN/);
  await assert.rejects(listen(""), /UNAUTHENTICATED/);
});

test("visibility rules", () => {
  const row = { permission: "payment.read", branchId: "b1" };
  assert.equal(staffCanSee({ permissions: ["*"], role: "TENANT_OWNER" }, row), true);
  assert.equal(staffCanSee({ permissions: ["payment.read"], role: "BRANCH_STAFF", branchId: "b1" }, row), true);
  assert.equal(staffCanSee({ permissions: ["payment.read"], role: "BRANCH_STAFF", branchId: "b2" }, row), false);
  assert.equal(staffCanSee({ permissions: ["customer.read"], role: "BRANCH_STAFF", branchId: "b1" }, row), false);
  assert.equal(staffCanSee({ permissions: ["payment.read"], role: "BRANCH_STAFF", branchId: "b2" }, { ...row, branchId: null }), true);
});
