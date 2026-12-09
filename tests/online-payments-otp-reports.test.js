import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createApp } from "../src/app.js";
import {
  EcommercePaymentAttempt,
  OtpDailyUsage,
  Payment,
  PaymentLink,
  Scheme,
  Tenant,
  WebhookEvent,
} from "../src/models/index.js";
import { createId } from "../src/lib/ids.js";
import { otpProvider } from "../src/integrations/otp.provider.js";
import { flushOtpUsage, istDay } from "../src/services/otp-usage/otp-usage-recorder.js";
import { otpAlerts } from "../src/services/otp-usage/otp-usage-report.service.js";
import { paymentAlerts } from "../src/services/online-payments-report.service.js";
import { gatewayFailureReason } from "../src/lib/payment-gateway-dto.js";
import { bearerFor, resetTestDb, seedBranch, seedCustomer, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";
import { seedPlatformAdminToken } from "./helpers/platform-mutation-happy-paths.js";

const app = createApp();
test.before(async () => { await startTestDb(); });
test.after(async () => { await stopTestDb(); });
test.beforeEach(async () => { await resetTestDb(); });

let receipt = 0;
async function seed() {
  const { tenant, branch, user } = await seedTenantUser();
  await Tenant.updateOne({ _id: tenant._id }, { $set: { status: "ACTIVE" } });
  const second = await seedBranch({ tenantId: tenant._id, code: "KOT", name: "Kothamangalam" });
  const customer = await seedCustomer({ tenantId: tenant._id, branchId: branch._id });
  // A tenant-wide owner (no home branch in the token), so reports cover every branch.
  user.branchId = null;
  return { tenant, branch, second, user, customer, token: bearerFor(user) };
}

function pay(ctx, fields) {
  receipt += 1;
  return Payment.create({
    tenantId: ctx.tenant._id,
    branchId: ctx.branch._id,
    schemeId: createId("scheme"),
    customerId: ctx.customer._id,
    receiptNumber: `R-${receipt}`,
    amountPaise: 100_000,
    mode: "ONLINE_GATEWAY",
    source: "CUSTOMER_APP",
    ...fields,
  });
}

const get = (token, path) => request(app).get(`/api/v1${path}`).set("authorization", `Bearer ${token}`);

test("payments: search by PhonePe ids, filter by account, and a readable PhonePe block", async () => {
  const ctx = await seed();
  const branchKey = `branch:${ctx.second._id}:acc_1`;
  await pay(ctx, { providerTransactionId: "T2512081234567890", gatewayMerchantOrderId: "SG-ORD-111", gatewayAccountKey: branchKey,
    providerPayload: { orderStatus: { state: "COMPLETED", paymentDetails: [{ state: "COMPLETED", paymentMode: "UPI_INTENT", transactionId: "T2512081234567890" }] } } });
  await pay(ctx, { status: "FAILED", gatewayMerchantOrderId: "SG-ORD-222",
    providerPayload: { orderStatus: { state: "FAILED", paymentDetails: [{ state: "FAILED", errorCode: "PAYMENT_DECLINED" }] } } });
  await pay(ctx, { mode: "CASH", source: "PORTAL" });

  const byTxn = await get(ctx.token, "/admin/payments?q=T2512081234567890");
  assert.equal(byTxn.status, 200);
  assert.equal(byTxn.body.data.length, 1);
  const row = byTxn.body.data[0];
  assert.equal(row.gateway.accountLabel, "Kothamangalam account");
  assert.equal(row.gateway.transactionId, "T2512081234567890");
  assert.equal(row.gateway.merchantOrderId, "SG-ORD-111");
  assert.equal(row.gateway.instrument, "UPI INTENT");
  assert.equal(row.providerPayload, undefined, "raw PhonePe payload is not sent to the panel");

  const byOrder = await get(ctx.token, "/admin/payments?q=SG-ORD-222");
  assert.equal(byOrder.body.data.length, 1);
  assert.deepEqual(byOrder.body.data[0].gateway.failureReason, { code: "PAYMENT_DECLINED", label: "Declined by the customer's bank" });
  assert.equal(byOrder.body.data[0].gateway.accountLabel, "Main account");

  const main = await get(ctx.token, "/admin/payments?gatewayAccountKey=MAIN&mode=ONLINE_GATEWAY");
  assert.deepEqual(main.body.data.map((p) => p.gatewayMerchantOrderId), ["SG-ORD-222"]);
  const branchOnly = await get(ctx.token, `/admin/payments?gatewayAccountKey=${encodeURIComponent(branchKey)}`);
  assert.deepEqual(branchOnly.body.data.map((p) => p.gatewayMerchantOrderId), ["SG-ORD-111"]);

  const cash = (await get(ctx.token, "/admin/payments?mode=CASH")).body.data[0];
  assert.equal(cash.gateway, null);
});

test("online payments summary: attempts, success rate, sources, accounts, reasons, stuck", async () => {
  const ctx = await seed();
  const branchKey = `branch:${ctx.second._id}:acc_1`;
  const old = new Date(Date.now() - 2 * 3_600_000);
  await pay(ctx, {});
  await pay(ctx, { gatewayAccountKey: branchKey });
  await pay(ctx, { status: "FAILED", providerPayload: { cancellationReason: "CUSTOMER_CANCELLED" } });
  const linkPaid = await pay(ctx, {});
  await PaymentLink.create({ tenantId: ctx.tenant._id, tokenHash: createId("tok"), amountPaise: 100_000, paymentId: linkPaid._id, status: "PAID" }).catch(async () => {
    // Fall back to the minimum fields if the link schema needs more.
    await PaymentLink.collection.insertOne({ _id: createId("plk"), tenantId: ctx.tenant._id, tokenHash: createId("tok"), amountPaise: 100_000, paymentId: linkPaid._id, createdAt: new Date(), updatedAt: new Date() });
  });
  const stuck = await pay(ctx, { status: "PENDING" });
  await Payment.collection.updateOne({ _id: stuck._id }, { $set: { createdAt: old } });
  await EcommercePaymentAttempt.collection.insertMany([
    { _id: createId("epay"), tenantId: ctx.tenant._id, customerId: ctx.customer._id, status: "SUCCEEDED", amountPaise: 250_000, createdAt: new Date(), updatedAt: new Date() },
    { _id: createId("epay"), tenantId: ctx.tenant._id, customerId: ctx.customer._id, status: "EXPIRED", amountPaise: 50_000, createdAt: new Date(), updatedAt: new Date() },
  ]);

  const res = await get(ctx.token, "/admin/payments/online-summary");
  assert.equal(res.status, 200);
  const s = res.body.data;
  assert.equal(s.totals.attempts, 7);
  assert.equal(s.totals.success, 4);
  assert.equal(s.totals.failed, 2);
  assert.equal(s.totals.pending, 1);
  assert.equal(s.totals.successRate, 66.7);
  assert.equal(s.totals.collectedPaise, 3 * 100_000 + 250_000);
  const source = Object.fromEntries(s.bySource.map((r) => [r.source, r]));
  assert.equal(source.APP.attempts, 4);
  assert.equal(source.LINK.attempts, 1);
  assert.equal(source.STORE.attempts, 2);
  const account = Object.fromEntries(s.byAccount.map((r) => [r.accountKey, r]));
  assert.equal(account.MAIN.attempts, 6);
  assert.equal(account[branchKey].label, "Kothamangalam account");
  const reasons = Object.fromEntries(s.failureReasons.map((r) => [r.code, r.count]));
  assert.deepEqual(reasons, { CUSTOMER_CANCELLED: 1, EXPIRED: 1 });
  assert.equal(s.stuckPending.count, 1);
  assert.equal(s.daily.length, 30);

  const scoped = await get(ctx.token, `/admin/payments/online-summary?gatewayAccountKey=${encodeURIComponent(branchKey)}`);
  assert.equal(scoped.body.data.totals.attempts, 1);
});

test("platform: online payments and OTP usage across jewellers, with webhook alerts", async () => {
  const ctx = await seed();
  await pay(ctx, {});
  await pay(ctx, { status: "FAILED" });
  for (let i = 0; i < 3; i += 1) {
    await WebhookEvent.collection.insertOne({ _id: createId("whk"), tenantId: ctx.tenant._id, provider: "PHONEPE", providerEventId: `e${i}`, status: "SIGNATURE_FAILED", createdAt: new Date(), updatedAt: new Date() });
  }
  await otpProvider.send({ tenantId: ctx.tenant._id, tenantCode: "TESTCO", mobile: "+919888877766", purpose: "LOGIN" });
  await flushOtpUsage();
  const platform = await seedPlatformAdminToken(app);
  const token = typeof platform === "string" ? platform : platform.token;

  const pays = await get(token, "/platform/reports/online-payments");
  assert.equal(pays.status, 200);
  const row = pays.body.data.tenants.find((t) => t.tenantId === ctx.tenant._id);
  assert.equal(row.attempts, 2);
  assert.equal(row.successRate, 50);
  assert.ok(row.alerts.some((a) => a.code === "WEBHOOK_LOGIN_FAILING"));
  assert.ok(pays.body.data.alerts.some((a) => a.tenantId === ctx.tenant._id));

  const otp = await get(token, "/platform/reports/otp-usage");
  assert.equal(otp.status, 200);
  assert.equal(otp.body.data.totals.sent, 1);
  assert.equal(otp.body.data.tenants[0].tenantId, ctx.tenant._id);
  assert.equal(otp.body.data.estimatedPlatformCostPaise, null);

  const detail = await get(token, `/platform/tenants/${ctx.tenant._id}/otp-usage`);
  assert.equal(detail.body.data.totals.requested, 1);
  const events = await get(token, `/platform/tenants/${ctx.tenant._id}/otp-usage/events`);
  assert.equal(events.body.data.length, 1);
  const tenantPays = await get(token, `/platform/tenants/${ctx.tenant._id}/online-payments`);
  assert.equal(tenantPays.body.data.totals.attempts, 2);

  // Jeweller staff can't reach the platform reports.
  assert.ok([401, 403].includes((await get(ctx.token, "/platform/reports/otp-usage")).status));
});

test("jeweller admin: OTP usage counts and the recent list, searchable by number", async () => {
  const ctx = await seed();
  const params = { tenantId: ctx.tenant._id, tenantCode: "TESTCO", mobile: "+919888877766", purpose: "LOGIN" };
  const sent = await otpProvider.send(params);
  await otpProvider.verify({ ...params, otp: "123456", otpId: sent.otpId });
  await otpProvider.send({ ...params, mobile: "+919777766655" });
  await flushOtpUsage();

  const usage = await get(ctx.token, "/admin/settings/otp-usage");
  assert.equal(usage.status, 200);
  assert.equal(usage.body.data.totals.sent, 2);
  assert.equal(usage.body.data.totals.verified, 1);
  assert.equal(usage.body.data.totals.verifiedRate, 50);
  assert.equal(usage.body.data.byPurpose[0].label, "Customer login");
  assert.equal(usage.body.data.smsAccount, "NONE");

  const all = await get(ctx.token, "/admin/settings/otp-usage/events");
  assert.equal(all.body.data.length, 2);
  const found = await get(ctx.token, "/admin/settings/otp-usage/events?mobile=9888877766");
  assert.equal(found.body.data.length, 1);
  assert.equal(found.body.data[0].status, "VERIFIED");
  assert.match(found.body.data[0].mobile, /\*/);
  assert.equal((await get(ctx.token, "/admin/settings/otp-usage/events?mobile=98888")).status, 400);
});

test("alerts: OTP spikes and low verify rates; payment success drops", async () => {
  const now = new Date("2026-12-08T10:00:00Z");
  const rows = [];
  for (let i = 1; i <= 14; i += 1) rows.push({ day: istDay(new Date(now - i * 86_400_000)), requested: 10, sent: 10, reused: 0, verified: 9 });
  rows.push({ day: istDay(now), requested: 120, sent: 120, reused: 0, verified: 6 });
  const codes = otpAlerts(rows, now).map((a) => a.code);
  assert.deepEqual(codes.sort(), ["OTP_LOW_VERIFY", "OTP_SPIKE"]);
  assert.deepEqual(otpAlerts(rows.slice(0, 14), now), []);

  const days = [
    { day: "2026-12-05", attempts: 40, success: 38, failed: 2, pending: 0 },
    { day: "2026-12-08", attempts: 12, success: 4, failed: 8, pending: 0 },
  ];
  assert.ok(paymentAlerts(days, { now }).some((a) => a.code === "SUCCESS_RATE_DROP"));
});

test("failure reasons read every stored PhonePe shape", () => {
  assert.equal(gatewayFailureReason({ initiationError: "boom" }).code, "INITIATION_FAILED");
  assert.equal(gatewayFailureReason({ payload: { state: "FAILED", errorCode: "INSUFFICIENT_FUNDS" } }).label, "Insufficient balance");
  assert.equal(gatewayFailureReason({ orderStatus: { state: "EXPIRED" } }).code, "EXPIRED");
  assert.equal(gatewayFailureReason({ orderStatus: { state: "FAILED", paymentDetails: [{ errorCode: "SOME_NEW_CODE" }] } }).label, "Some new code");
  assert.equal(gatewayFailureReason(null), null);
});
