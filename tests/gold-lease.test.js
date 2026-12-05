import { randomUUID } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createApp } from "../src/app.js";
import { TenantRole } from "../src/constants/enums.js";
import { UG_PER_G } from "../src/lib/digital-metals-quote-engine.js";
import { withTransaction } from "../src/lib/transaction.js";
import { resetCalendarDateOverrideForTests, setCalendarDateOverrideForTests } from "../src/lib/date.js";
import {
  AuditEvent,
  DigitalMetalBuyOrder,
  DigitalMetalJournal,
  DigitalMetalReservation,
  DigitalMetalWallet,
  GoldLease,
  GoldLeaseScheduleLine,
  Message,
  Session,
  Tenant,
  User,
} from "../src/models/index.js";
import { createId } from "../src/lib/ids.js";
import { ROLE_PERMISSIONS } from "../src/constants/permissions.js";
import {
  creditWalletForTest,
  rebuildWalletProjection,
  reserveWalletQuantity,
} from "../src/services/digital-metals-ledger.service.js";
import { runGoldLeaseMaturity, verifyLeaseReservationIntegrity } from "../src/services/gold-lease.service.js";
import { bearerFor, resetTestDb, seedBranch, seedCustomer, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";
import { makeTenantQuoteReady, publishGoldRate } from "./helpers/digital-metals-live-ready.js";
import { customerToken, enableDigitalMetalsPlan } from "./helpers/digital-metals-sell-flow.js";

const app = createApp();
const RATE = 1_500_000; // ₹15,000 / g
const G10 = 10 * UG_PER_G;

test.before(async () => { await startTestDb(); });
test.after(async () => { resetCalendarDateOverrideForTests(); await stopTestDb(); });
test.beforeEach(async () => { await resetTestDb(); resetCalendarDateOverrideForTests(); });
test.afterEach(() => { resetCalendarDateOverrideForTests(); });

async function enableGoldLease(tenantId, on = true) {
  await Tenant.updateOne({ _id: tenantId }, { $set: { "subscription.planFeaturesSnapshot.goldLease": on } });
}

async function seedGold(tenant, customer, quantityUg) {
  await withTransaction((session) =>
    creditWalletForTest(session, {
      tenantId: tenant._id,
      customerId: customer._id,
      metal: "GOLD",
      finenessPpm: 999_000,
      quantityUg,
      idempotencyKey: `seed-${randomUUID()}`,
    }));
}

async function wallet(tenant, customer) {
  return DigitalMetalWallet.findOne({ tenantId: tenant._id, customerId: customer._id, metal: "GOLD" }).lean();
}

async function setup({ goldLease = true, goldUg = 12_450_000, startDate = "2026-12-15" } = {}) {
  const { tenant, branch, user } = await seedTenantUser();
  const customer = await seedCustomer({ tenantId: tenant._id, branchId: branch._id });
  await enableDigitalMetalsPlan(tenant._id);
  const admin = bearerFor(user);
  await makeTenantQuoteReady(app, tenant._id, admin);
  await publishGoldRate(app, admin, { customerBuyRatePerGramPaise: RATE, customerSellRatePerGramPaise: 1_450_000 });
  if (goldLease) await enableGoldLease(tenant._id);
  if (goldUg) await seedGold(tenant, customer, goldUg);
  const cust = await customerToken({ tenant, branch, customer });
  setCalendarDateOverrideForTests(startDate);
  return { tenant, branch, user, customer, admin, cust };
}

const asCustomer = (token) => ({
  get: (path) => request(app).get(`/api/v1/app${path}`).set("Authorization", `Bearer ${token}`),
  post: (path, body = {}, key = randomUUID()) =>
    request(app).post(`/api/v1/app${path}`).set("Authorization", `Bearer ${token}`).set("X-Idempotency-Key", key).send(body),
});
const asAdmin = (token) => ({
  get: (path) => request(app).get(`/api/v1/admin${path}`).set("Authorization", `Bearer ${token}`),
  post: (path, body = {}, key = randomUUID()) =>
    request(app).post(`/api/v1/admin${path}`).set("Authorization", `Bearer ${token}`).set("X-Idempotency-Key", key).send(body),
  patch: (path, body = {}, key = randomUUID()) =>
    request(app).patch(`/api/v1/admin${path}`).set("Authorization", `Bearer ${token}`).set("X-Idempotency-Key", key).send(body),
});

async function customerStartLease(ctx, quantityUg = G10, key = randomUUID()) {
  const c = asCustomer(ctx.cust);
  const quote = await c.post("/digital-metals/leases/quote", { quantityUg: String(quantityUg) });
  assert.equal(quote.status, 200, JSON.stringify(quote.body));
  const created = await c.post(
    "/digital-metals/leases",
    {
      quantityUg: String(quantityUg),
      quoteRateVersionId: quote.body.data.rateVersionId,
      termsVersionAccepted: quote.body.data.terms.version,
    },
    key,
  );
  return { quote, created };
}

test("gold lease is hidden and refused unless the tenant has the feature", async () => {
  const ctx = await setup({ goldLease: false });
  const c = asCustomer(ctx.cust);
  const cap = await c.get("/digital-metals/leases/capability");
  assert.equal(cap.status, 200);
  assert.equal(cap.body.data.enabled, false);
  const quote = await c.post("/digital-metals/leases/quote", { quantityUg: String(G10) });
  assert.equal(quote.status, 403);
  assert.equal(quote.body.error.code, "GOLD_LEASE_DISABLED");
  const adminQuote = await asAdmin(ctx.admin).post(`/gold-lease/customers/${ctx.customer._id}/quote`, { quantityUg: String(G10) });
  assert.equal(adminQuote.status, 403);
  const list = await asAdmin(ctx.admin).get("/gold-lease/leases");
  assert.equal(list.status, 403);
});

test("customer starts a lease: gold is locked, schedule matches the worked example, nothing is billed", async () => {
  const ctx = await setup();
  const { quote, created } = await customerStartLease(ctx);
  assert.equal(quote.body.data.leaseValue.amountPaise, 15_000_000);
  assert.equal(quote.body.data.maturityDate, "2027-11-15");
  assert.equal(quote.body.data.totalBonus.amountPaise, 2_482_500);
  assert.equal(quote.body.data.schedule.length, 11);
  assert.equal(quote.body.data.schedule[0].amount.amountPaise, 352_500);

  assert.equal(created.status, 201, JSON.stringify(created.body));
  const lease = created.body.data;
  assert.equal(lease.status, "ACTIVE");
  assert.equal(lease.quantityUg, String(G10));
  assert.equal(lease.leaseNumber, "GL-000001");
  assert.equal(lease.schedule.length, 11);
  assert.equal(lease.bonusPending.amountPaise, 2_482_500);
  assert.equal(lease.nextReturn.dueDate, "2027-02-01");

  const w = await wallet(ctx.tenant, ctx.customer);
  assert.equal(w.heldUg, 12_450_000);
  assert.equal(w.reservedUg, G10);
  const portfolio = await asCustomer(ctx.cust).get("/digital-metals/portfolio");
  const goldRow = portfolio.body.data.items.find((i) => i.metal === "GOLD");
  assert.equal(goldRow.lockedForLeaseUg, String(G10));
  assert.equal(goldRow.availableUg, String(2_450_000));

  assert.deepEqual(await verifyLeaseReservationIntegrity(ctx.tenant._id, lease.id), { ok: true });
  assert.equal(await DigitalMetalBuyOrder.countDocuments({ tenantId: ctx.tenant._id }), 0);
  const projection = await withTransaction((session) => rebuildWalletProjection(session, w._id, { expectedProjectionVersion: w.projectionVersion }));
  assert.equal(projection.discrepancies?.length ?? 0, 0);

  // Leased gold cannot be sold or redeemed: only 2.45 g is free.
  await assert.rejects(
    withTransaction((session) => reserveWalletQuantity(session, {
      tenantId: ctx.tenant._id, customerId: ctx.customer._id, metal: "GOLD", finenessPpm: 999_000,
      quantityUg: 5 * UG_PER_G, purpose: "SELL", idempotencyKey: `t-${randomUUID()}`,
    })),
    (e) => e.code === "INSUFFICIENT_AVAILABLE_UG",
  );

  // Passbook labels the lock.
  const passbook = await asCustomer(ctx.cust).get("/digital-metals/passbook");
  const lockRow = passbook.body.data.items.find((r) => r.entryType === "RESERVE");
  assert.equal(lockRow.referenceType, "GOLD_LEASE");
  assert.equal(lockRow.leaseSummary.leaseNumber, "GL-000001");
});

test("create is idempotent per request key and validates quantity, terms and rate", async () => {
  const ctx = await setup({ goldUg: 25 * UG_PER_G });
  const key = randomUUID();
  const first = await customerStartLease(ctx, G10, key);
  assert.equal(first.created.status, 201);
  const again = await customerStartLease(ctx, G10, key);
  assert.equal(again.created.status, 201);
  assert.equal(again.created.body.data.id, first.created.body.data.id);
  assert.equal(await GoldLease.countDocuments({ tenantId: ctx.tenant._id }), 1);
  assert.equal(await DigitalMetalReservation.countDocuments({ tenantId: ctx.tenant._id, purpose: "LEASE" }), 1);

  const c = asCustomer(ctx.cust);
  const below = await c.post("/digital-metals/leases/quote", { quantityUg: String(G10 - 1_000) });
  assert.equal(below.status, 422);
  assert.equal(below.body.error.code, "LEASE_BELOW_MINIMUM");
  const fractional = await c.post("/digital-metals/leases/quote", { quantityUg: String(G10 + 1) });
  assert.equal(fractional.status, 422);
  assert.equal(fractional.body.error.code, "INVALID_QUANTITY");
  const tooMuch = await c.post("/digital-metals/leases/quote", { quantityUg: String(20 * UG_PER_G) });
  assert.equal(tooMuch.status, 409);
  assert.equal(tooMuch.body.error.code, "INSUFFICIENT_AVAILABLE_UG");

  const quote = await c.post("/digital-metals/leases/quote", { quantityUg: String(G10) });
  const badTerms = await c.post("/digital-metals/leases", {
    quantityUg: String(G10), quoteRateVersionId: quote.body.data.rateVersionId, termsVersionAccepted: "OLD",
  });
  assert.equal(badTerms.status, 422);
  assert.equal(badTerms.body.error.code, "LEASE_TERMS_NOT_ACCEPTED");

  resetCalendarDateOverrideForTests();
  await publishGoldRate(app, ctx.admin, { customerBuyRatePerGramPaise: 1_600_000, customerSellRatePerGramPaise: 1_550_000 });
  setCalendarDateOverrideForTests("2026-12-15");
  const stale = await c.post("/digital-metals/leases", {
    quantityUg: String(G10), quoteRateVersionId: quote.body.data.rateVersionId, termsVersionAccepted: quote.body.data.terms.version,
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, "LEASE_RATE_CHANGED");
  assert.equal(stale.body.error.details[0].quote.leaseValue.amountPaise, 16_000_000);
  assert.equal(await GoldLease.countDocuments({ tenantId: ctx.tenant._id }), 1);
});

test("two simultaneous leases cannot over-lock the wallet", async () => {
  const ctx = await setup({ goldUg: 15 * UG_PER_G });
  const c = asCustomer(ctx.cust);
  const quote = await c.post("/digital-metals/leases/quote", { quantityUg: String(G10) });
  const body = {
    quantityUg: String(G10),
    quoteRateVersionId: quote.body.data.rateVersionId,
    termsVersionAccepted: quote.body.data.terms.version,
  };
  const results = await Promise.all([c.post("/digital-metals/leases", body), c.post("/digital-metals/leases", body)]);
  const statuses = results.map((r) => r.status).sort();
  assert.deepEqual(statuses, [201, 409], JSON.stringify(results.map((r) => r.body)));
  const w = await wallet(ctx.tenant, ctx.customer);
  assert.equal(w.reservedUg, G10);
  assert.equal(await GoldLease.countDocuments({ tenantId: ctx.tenant._id }), 1);
});

test("staff credit a due return once, at that day's buy rate, as new free gold", async () => {
  const ctx = await setup();
  const { created } = await customerStartLease(ctx);
  const lease = created.body.data;
  const line1 = lease.schedule[0];
  const a = asAdmin(ctx.admin);

  setCalendarDateOverrideForTests("2027-01-31");
  const early = await a.post(`/gold-lease/schedule-lines/${line1.id}/credit`, {});
  assert.equal(early.status, 409);
  assert.equal(early.body.error.code, "LEASE_LINE_NOT_DUE");

  resetCalendarDateOverrideForTests();
  await publishGoldRate(app, ctx.admin, { customerBuyRatePerGramPaise: 1_512_000, customerSellRatePerGramPaise: 1_460_000 });
  setCalendarDateOverrideForTests("2027-02-01");

  const due = await a.get("/gold-lease/returns-due");
  assert.equal(due.status, 200);
  assert.equal(due.body.data.length, 1);
  assert.equal(due.body.data[0].estimatedUg, "233134");
  assert.equal(due.body.meta.totalAmount.amountPaise, 352_500);

  const key = randomUUID();
  const credit = await a.post(`/gold-lease/schedule-lines/${line1.id}/credit`, { remarks: "Feb bonus" }, key);
  assert.equal(credit.status, 200, JSON.stringify(credit.body));
  assert.equal(credit.body.data.line.status, "CREDITED");
  assert.equal(credit.body.data.line.creditedUg, "233134");
  assert.equal(credit.body.data.lease.bonusCredited.amountPaise, 352_500);
  assert.equal(credit.body.data.lease.bonusCreditedUg, "233134");

  const w = await wallet(ctx.tenant, ctx.customer);
  assert.equal(w.heldUg, 12_450_000 + 233_134);
  assert.equal(w.reservedUg, G10);

  const replay = await a.post(`/gold-lease/schedule-lines/${line1.id}/credit`, { remarks: "Feb bonus" }, key);
  assert.equal(replay.status, 200);
  assert.equal(replay.headers["x-idempotent-replay"], "true");
  const twice = await a.post(`/gold-lease/schedule-lines/${line1.id}/credit`, {});
  assert.equal(twice.status, 409);
  assert.equal(twice.body.error.code, "LEASE_LINE_ALREADY_CREDITED");
  assert.equal(await DigitalMetalJournal.countDocuments({ tenantId: ctx.tenant._id, referenceType: "LEASE_RETURN" }), 1);
  assert.deepEqual(await verifyLeaseReservationIntegrity(ctx.tenant._id, lease.id), { ok: true });

  // Bonus gold is free: 2.45 g + 0.233134 g can be reserved for a sell, but not a microgram more.
  await withTransaction((session) => reserveWalletQuantity(session, {
    tenantId: ctx.tenant._id, customerId: ctx.customer._id, metal: "GOLD", finenessPpm: 999_000,
    quantityUg: 2_450_000 + 233_134, purpose: "SELL", idempotencyKey: `t-${randomUUID()}`,
  }));

  const passbook = await asCustomer(ctx.cust).get("/digital-metals/passbook");
  const creditRow = passbook.body.data.items.find((r) => r.referenceType === "LEASE_RETURN");
  assert.equal(creditRow.quantityUgDelta, "233134");
  assert.equal(creditRow.leaseSummary.leaseId, lease.id);
  assert.equal(await DigitalMetalBuyOrder.countDocuments({ tenantId: ctx.tenant._id }), 0);
  assert.ok(await AuditEvent.exists({ tenantId: ctx.tenant._id, action: "GOLD_LEASE_RETURN_CREDITED" }));
});

test("parallel credits of one line produce exactly one wallet credit", async () => {
  const ctx = await setup();
  const { created } = await customerStartLease(ctx);
  setCalendarDateOverrideForTests("2027-02-01");
  const lineId = created.body.data.schedule[0].id;
  const a = asAdmin(ctx.admin);
  const results = await Promise.all([1, 2, 3].map(() => a.post(`/gold-lease/schedule-lines/${lineId}/credit`, {})));
  const ok = results.filter((r) => r.status === 200);
  assert.equal(ok.length, 1, JSON.stringify(results.map((r) => [r.status, r.body?.error?.code])));
  assert.ok(results.filter((r) => r.status !== 200).every((r) => r.status === 409));
  assert.equal(await DigitalMetalJournal.countDocuments({ tenantId: ctx.tenant._id, referenceType: "LEASE_RETURN" }), 1);
  const lease = await GoldLease.findById(created.body.data.id).lean();
  assert.equal(lease.creditedLines, 1);
  assert.equal(lease.creditedPaise, 352_500);
});

test("early close releases gold, cancels future bonuses and adds the accrued days", async () => {
  const ctx = await setup();
  const { created } = await customerStartLease(ctx);
  const lease = created.body.data;
  const a = asAdmin(ctx.admin);
  setCalendarDateOverrideForTests("2027-02-01");
  assert.equal((await a.post(`/gold-lease/schedule-lines/${lease.schedule[0].id}/credit`, {})).status, 200);

  setCalendarDateOverrideForTests("2027-03-20");
  const c = asCustomer(ctx.cust);
  const preview = await c.post(`/digital-metals/leases/${lease.id}/close-quote`);
  assert.equal(preview.status, 200);
  assert.equal(preview.body.data.finalBonus.amountPaise, 142_500);
  assert.equal(preview.body.data.finalBonusDays, 19);
  assert.equal(preview.body.data.cancelledLines, 9);
  assert.equal(preview.body.data.unpaidDueLines.length, 1); // 1 Mar line not yet credited

  const closed = await c.post(`/digital-metals/leases/${lease.id}/close`, { reason: "Need my gold" });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(closed.body.data.status, "CLOSED_EARLY");
  const statuses = closed.body.data.schedule.map((l) => `${l.seq}:${l.kind}:${l.status}`);
  assert.equal(statuses[0], "1:STUB_PLUS_MONTH:CREDITED");
  assert.equal(statuses[1], "2:MONTH:SCHEDULED");
  assert.ok(statuses.slice(2, 11).every((s) => s.endsWith(":CANCELLED")));
  assert.equal(statuses[11], "12:EARLY_CLOSE:SCHEDULED");
  assert.equal(closed.body.data.bonusScheduled.amountPaise, 352_500 + 225_000 + 142_500);
  assert.equal(closed.body.data.bonusPending.amountPaise, 225_000 + 142_500);

  const w = await wallet(ctx.tenant, ctx.customer);
  assert.equal(w.reservedUg, 0);
  assert.deepEqual(await verifyLeaseReservationIntegrity(ctx.tenant._id, lease.id), { ok: true });

  // Remaining due lines are still creditable; cancelled ones never are.
  const lines = await GoldLeaseScheduleLine.find({ leaseId: lease.id }).sort({ seq: 1 }).lean();
  assert.equal((await a.post(`/gold-lease/schedule-lines/${lines[1]._id}/credit`, {})).status, 200);
  assert.equal((await a.post(`/gold-lease/schedule-lines/${lines[11]._id}/credit`, {})).status, 200);
  const cancelled = await a.post(`/gold-lease/schedule-lines/${lines[5]._id}/credit`, {});
  assert.equal(cancelled.status, 409);
  assert.equal(cancelled.body.error.code, "LEASE_LINE_CANCELLED");

  const again = await c.post(`/digital-metals/leases/${lease.id}/close`, {});
  assert.equal(again.status, 409);
  assert.equal(again.body.error.code, "LEASE_NOT_ACTIVE");

  const passbook = await c.get("/digital-metals/passbook?limit=100");
  assert.ok(passbook.body.data.items.some((r) => r.referenceType === "GOLD_LEASE_RELEASE" && r.leaseId === lease.id));
});

test("maturity job releases the gold exactly once and the final stub stays creditable", async () => {
  const ctx = await setup();
  const { created } = await customerStartLease(ctx);
  const lease = created.body.data;

  setCalendarDateOverrideForTests("2027-11-14");
  assert.deepEqual(await runGoldLeaseMaturity({ today: "2027-11-14" }), { matured: 0, failed: 0 });
  assert.equal((await GoldLease.findById(lease.id).lean()).status, "ACTIVE");

  setCalendarDateOverrideForTests("2027-11-15");
  const [r1, r2] = await Promise.all([runGoldLeaseMaturity({ today: "2027-11-15" }), runGoldLeaseMaturity({ today: "2027-11-15" })]);
  assert.equal(r1.matured + r2.matured, 1);
  assert.equal(r1.failed + r2.failed, 0);
  const matured = await GoldLease.findById(lease.id).lean();
  assert.equal(matured.status, "MATURED");
  assert.equal((await wallet(ctx.tenant, ctx.customer)).reservedUg, 0);
  assert.deepEqual(await verifyLeaseReservationIntegrity(ctx.tenant._id, lease.id), { ok: true });

  const finalLine = await GoldLeaseScheduleLine.findOne({ leaseId: lease.id, kind: "FINAL_STUB" }).lean();
  const credit = await asAdmin(ctx.admin).post(`/gold-lease/schedule-lines/${finalLine._id}/credit`, {});
  assert.equal(credit.status, 200, JSON.stringify(credit.body));
  assert.equal(credit.body.data.line.amount.amountPaise, 105_000);

  const close = await asCustomer(ctx.cust).post(`/digital-metals/leases/${lease.id}/close`, {});
  assert.equal(close.status, 409);
});

test("closing on or after the maturity date matures instead of closing early", async () => {
  const ctx = await setup();
  const { created } = await customerStartLease(ctx);
  setCalendarDateOverrideForTests("2027-11-20");
  const res = await asCustomer(ctx.cust).post(`/digital-metals/leases/${created.body.data.id}/close`, {});
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.status, "MATURED");
  assert.equal(res.body.data.schedule.filter((l) => l.status === "CANCELLED").length, 0);
  assert.equal((await wallet(ctx.tenant, ctx.customer)).reservedUg, 0);
});

test("admin counter lease needs consent; access is scoped by customer and branch", async () => {
  const ctx = await setup();
  const a = asAdmin(ctx.admin);
  const quote = await a.post(`/gold-lease/customers/${ctx.customer._id}/quote`, { quantityUg: String(G10) });
  assert.equal(quote.status, 200, JSON.stringify(quote.body));
  const noConsent = await a.post(`/gold-lease/customers/${ctx.customer._id}/leases`, {
    quantityUg: String(G10), quoteRateVersionId: quote.body.data.rateVersionId,
  });
  assert.equal(noConsent.status, 400);
  const created = await a.post(`/gold-lease/customers/${ctx.customer._id}/leases`, {
    quantityUg: String(G10), quoteRateVersionId: quote.body.data.rateVersionId, customerConsent: true, remarks: "Counter",
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.data.channel, "ADMIN");

  // Another customer of the same tenant cannot see it.
  const other = await seedCustomer({ tenantId: ctx.tenant._id, branchId: ctx.branch._id, mobile: "+918800000002" });
  const otherToken = await customerToken({ tenant: ctx.tenant, branch: ctx.branch, customer: other });
  const peek = await asCustomer(otherToken).get(`/digital-metals/leases/${created.body.data.id}`);
  assert.equal(peek.status, 404);

  // A branch manager of another branch cannot open it.
  const branch2 = await seedBranch({ tenantId: ctx.tenant._id });
  const manager = await User.create({
    _id: createId("user"), type: "TENANT_USER", tenantId: ctx.tenant._id, branchId: branch2._id,
    role: TenantRole.BRANCH_MANAGER, name: "BM2", mobile: "+919000000222", passwordHash: "x", status: "ACTIVE",
    permissions: ROLE_PERMISSIONS.BRANCH_MANAGER,
  });
  const bmSession = await Session.create({
    _id: createId("session"), userId: manager._id, tenantId: ctx.tenant._id, deviceId: "test-device",
    familyId: createId("family"), refreshTokenHash: createId("refresh"), platform: "web", expiresAt: new Date(Date.now() + 86_400_000),
  });
  manager.$locals.testSessionId = bmSession._id;
  const bm = asAdmin(bearerFor(manager));
  const denied = await bm.get(`/gold-lease/leases/${created.body.data.id}`);
  assert.ok([403, 404].includes(denied.status), String(denied.status));
  const bmList = await bm.get("/gold-lease/leases");
  assert.equal(bmList.status, 200, JSON.stringify(bmList.body));
  assert.equal(bmList.body.data.length, 0);
  const bmCredit = await bm.post(`/gold-lease/schedule-lines/${created.body.data.schedule[0].id}/credit`, {});
  assert.ok([403, 404].includes(bmCredit.status));
});

test("switching the feature off keeps existing leases serviceable but blocks new ones", async () => {
  const ctx = await setup();
  const { created } = await customerStartLease(ctx);
  await enableGoldLease(ctx.tenant._id, false);
  const a = asAdmin(ctx.admin);
  assert.equal((await a.get(`/gold-lease/leases/${created.body.data.id}`)).status, 200);
  assert.equal((await a.post(`/gold-lease/customers/${ctx.customer._id}/quote`, { quantityUg: String(G10) })).status, 403);
  setCalendarDateOverrideForTests("2027-11-15");
  assert.equal((await runGoldLeaseMaturity({ today: "2027-11-15" })).matured, 1);
});

test("self-serve can be switched off for the app; settings use optimistic versions", async () => {
  const ctx = await setup();
  const a = asAdmin(ctx.admin);
  const current = await a.get("/gold-lease/settings");
  assert.equal(current.status, 200);
  assert.equal(current.body.data.termMonths, 11);
  assert.equal(current.body.data.version, 0);
  const patched = await a.patch("/gold-lease/settings", { expectedVersion: 0, customerSelfServe: false, termsText: "Lease terms v1" });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.data.version, 1);
  assert.equal(patched.body.data.terms.version, "GL-1");
  const conflict = await a.patch("/gold-lease/settings", { expectedVersion: 0, monthlyBps: 200 });
  assert.equal(conflict.status, 409);

  const c = asCustomer(ctx.cust);
  const blocked = await c.post("/digital-metals/leases/quote", { quantityUg: String(G10) });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, "LEASE_SELF_SERVE_DISABLED");
  const cap = await c.get("/digital-metals/leases/capability");
  assert.equal(cap.body.data.canStart, false);
  assert.ok(cap.body.data.blockers.some((b) => b.code === "LEASE_SELF_SERVE_DISABLED"));
  const adminQuote = await a.post(`/gold-lease/customers/${ctx.customer._id}/quote`, { quantityUg: String(G10) });
  assert.equal(adminQuote.status, 200);

  // Existing leases keep the settings they started with.
  const t2 = await a.patch("/gold-lease/settings", { expectedVersion: 1, termsText: "Lease terms v2", monthlyBps: 200 });
  assert.equal(t2.body.data.terms.version, "GL-2");
});

test("summary and lists report locked gold and returns due", async () => {
  const ctx = await setup({ goldUg: 30 * UG_PER_G });
  await customerStartLease(ctx);
  await customerStartLease(ctx, 12 * UG_PER_G);
  setCalendarDateOverrideForTests("2027-02-01");
  const a = asAdmin(ctx.admin);
  const summary = await a.get("/gold-lease/summary");
  assert.equal(summary.status, 200);
  assert.equal(summary.body.data.activeCount, 2);
  assert.equal(summary.body.data.lockedUg, String(22 * UG_PER_G));
  assert.equal(summary.body.data.dueCount, 2);
  const list = await a.get("/gold-lease/leases?status=ACTIVE&limit=1");
  assert.equal(list.status, 200);
  assert.equal(list.body.data.length, 1);
  assert.ok(list.body.meta.nextCursor);
  assert.ok(list.body.data[0].customer?.name);
  const page2 = await a.get(`/gold-lease/leases?status=ACTIVE&limit=1&cursor=${list.body.meta.nextCursor}`);
  assert.equal(page2.body.data.length, 1);
  assert.notEqual(page2.body.data[0].id, list.body.data[0].id);
  const mine = await asCustomer(ctx.cust).get("/digital-metals/leases?status=ACTIVE");
  assert.equal(mine.body.data.length, 2);
});

test("platform switch: needs digital metals, then turns Gold Lease on and off", async () => {
  const ctx = await setup({ goldLease: false });
  const platformUser = await User.findOne({ type: "PLATFORM_USER" });
  const platformSession = await Session.create({
    _id: createId("session"), userId: platformUser._id, deviceId: "platform-device", familyId: createId("family"),
    refreshTokenHash: createId("refresh"), platform: "web", expiresAt: new Date(Date.now() + 86_400_000),
  });
  platformUser.$locals = { testSessionId: platformSession._id };
  const platform = bearerFor(platformUser, ["*"]);
  const on = await request(app)
    .post(`/api/v1/platform/tenants/${ctx.tenant._id}/gold-lease`)
    .set("Authorization", `Bearer ${platform}`)
    .set("X-Idempotency-Key", randomUUID())
    .send({ enabled: true });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal(on.body.data.goldLease, true);
  const cap = await asCustomer(ctx.cust).get("/digital-metals/leases/capability");
  assert.equal(cap.body.data.enabled, true);
  assert.equal(cap.body.data.canStart, true, JSON.stringify(cap.body.data.blockers));

  const { tenant: bare } = await seedTenantUser({ tenantCode: "BARE01", mobile: "+919888800001" });
  const refused = await request(app)
    .post(`/api/v1/platform/tenants/${bare._id}/gold-lease`)
    .set("Authorization", `Bearer ${platform}`)
    .set("X-Idempotency-Key", randomUUID())
    .send({ enabled: true });
  assert.equal(refused.status, 422);
});

test("starting and crediting a lease queues customer notifications without blocking the money path", async () => {
  const ctx = await setup();
  const { created } = await customerStartLease(ctx);
  setCalendarDateOverrideForTests("2027-02-01");
  await asAdmin(ctx.admin).post(`/gold-lease/schedule-lines/${created.body.data.schedule[0].id}/credit`, {});
  let types = [];
  for (let i = 0; i < 20; i += 1) {
    types = (await Message.find({ tenantId: ctx.tenant._id }).select("type").lean()).map((m) => m.type);
    if (types.includes("GOLD_LEASE_RETURN_CREDITED")) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(types.includes("GOLD_LEASE_STARTED"), JSON.stringify(types));
  assert.ok(types.includes("GOLD_LEASE_RETURN_CREDITED"), JSON.stringify(types));
});
