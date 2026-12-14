import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { createApp } from "../src/app.js";
import { createId } from "../src/lib/ids.js";
import { calendarMonthBoundsFromKey } from "../src/lib/calendar-cycle.js";
import { monthKey } from "../src/lib/date.js";
import { Customer, Payment, PaymentIntent, Scheme, Session, Tenant } from "../src/models/index.js";
import { PaymentIntentStatus, PaymentStatus, SchemeStatus, TenantRole } from "../src/constants/enums.js";
import { signAccessToken } from "../src/services/token.service.js";
import { resetTestDb, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";

const app = createApp();
const redirectUrl = "http://localhost:5173/pay/return";
const cycle = monthKey();

test.before(async () => { await startTestDb(); });
test.after(async () => { await stopTestDb(); });
test.beforeEach(async () => { await resetTestDb(); });

async function seedCustomerContext({ planSnapshot, extra }) {
  const { tenant, branch, user } = await seedTenantUser({
    role: TenantRole.TENANT_OWNER,
    mobile: `+9197${String(Date.now()).slice(-8)}`,
  });
  await Tenant.updateOne({ _id: tenant._id }, { $set: {
    "operations.customerAppPaymentsEnabled": true,
    "operations.customerAppWriteEnabled": true,
    integrationSecrets: { phonepe: { clientId: "TEST", clientSecret: "plain.secret", clientVersion: 1,
      webhookUsername: "u", webhookPassword: "p", environment: "SANDBOX" } },
  } });
  const customer = await Customer.create({
    _id: createId("customer"), tenantId: tenant._id, branchId: branch._id,
    customerNumber: `C${Date.now()}`, name: "Retry", mobile: `+9188${String(Date.now()).slice(-8)}`,
  });
  const scheme = await Scheme.create({
    _id: createId("scheme"), tenantId: tenant._id, branchId: branch._id, customerId: customer._id,
    planId: createId("schemePlan"), enrollmentNumber: `ENR-A-${Date.now()}`,
    planSnapshot, valueBasis: "CASH", status: SchemeStatus.ACTIVE,
    createdBy: user._id, version: 1, ...extra,
  });
  const session = await Session.create({
    _id: createId("session"), customerId: customer._id, tenantId: tenant._id, deviceId: "d",
    familyId: createId("family"), refreshTokenHash: createId("refresh"), platform: "android",
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  const token = signAccessToken({ id: customer._id, type: "CUSTOMER", tenantId: tenant._id, branchId: branch._id,
    role: "CUSTOMER", permissions: [], deviceId: "d", securityVersion: 0, sessionId: session._id });
  return { scheme, token, tenant };
}

function fixedContext() {
  return seedCustomerContext({
    planSnapshot: {
      paymentPattern: "FIXED",
      paymentRules: { partialPaymentAllowed: false, advancePaymentAllowed: false },
    },
    extra: {
      paymentPattern: "FIXED",
      startDate: "2026-01-01",
      maturityDate: "2026-12-01",
      installmentAmountPaise: 100_000,
      installments: [{ number: 1, dueDate: "2026-01-05", amountPaise: 100_000, paidPaise: 0, status: "DUE", graceEndsAt: "2026-01-10" }],
    },
  });
}

function flexibleContext(maxPaymentsPerCycle = 2) {
  return seedCustomerContext({
    planSnapshot: {
      valueBasis: "CASH",
      paymentPattern: "FLEXIBLE",
      flexibleRules: {
        flexiblePhaseCycles: 2,
        cappedPhaseCycles: 2,
        flexiblePhase: { minimumPaymentPaise: 10000, maximumPaymentPaise: 2500000, paymentIncrementPaise: 1000, minTotalPaise: 0, maxPaymentsPerCycle, paymentsRequiredPerCycle: 0 },
        cappedPhase: { minimumPaymentPaise: 10000, paymentIncrementPaise: 1000, allowFinalRemainderBelowMinimum: true, allowFutureCyclePayment: false, maxAdvanceCycles: 0 },
      },
    },
    extra: {
      paymentPattern: "FLEXIBLE",
      startDate: `${cycle}-01`,
      maturityDate: calendarMonthBoundsFromKey(cycle).cycleEnd,
      cycles: [{ cycle, capPaise: 250000, paidPaise: 0, remainingPaise: 250000, status: "UPCOMING",
        expiresAt: calendarMonthBoundsFromKey(cycle).expiresAt }],
      flexiblePhase: "FLEXIBLE",
      positionVersion: 0,
    },
  });
}

const headers = (token) => ({ authorization: `Bearer ${token}` });

async function payableRange(ctx) {
  const res = await request(app).get(`/api/v1/app/schemes/${ctx.scheme._id}/payable-range`).set(headers(ctx.token));
  assert.equal(res.status, 200);
  return res.body.data;
}

async function fixedPay(ctx) {
  return request(app).post(`/api/v1/app/schemes/${ctx.scheme._id}/pay`)
    .set(headers(ctx.token))
    .set("x-idempotency-key", randomUUID())
    .set("x-checkout-channel", "hosted")
    .send({ amountPaise: 100_000, redirectUrl });
}

async function flexibleIntent(ctx, amountPaise) {
  const range = await payableRange(ctx);
  return request(app).post(`/api/v1/app/schemes/${ctx.scheme._id}/payment-intents`)
    .set(headers(ctx.token))
    .set("x-idempotency-key", randomUUID())
    .set("x-checkout-channel", "hosted")
    .send({ amountPaise, expectedPositionVersion: range.positionVersion, redirectUrl });
}

test("fixed: an abandoned checkout does not hide the installment, and a retry succeeds", async () => {
  const ctx = await fixedContext();
  const first = await fixedPay(ctx);
  assert.equal(first.status, 201, JSON.stringify(first.body));

  const range = await payableRange(ctx);
  assert.equal(range.payable, true);

  const retry = await fixedPay(ctx);
  assert.equal(retry.status, 201, JSON.stringify(retry.body));
  const pendingIntents = await PaymentIntent.find({ schemeId: ctx.scheme._id, status: PaymentIntentStatus.PENDING }).lean();
  assert.equal(pendingIntents.length, 1);
  const superseded = await Payment.find({ schemeId: ctx.scheme._id, status: PaymentStatus.FAILED }).lean();
  assert.equal(superseded.length, 1);
  assert.equal(superseded[0].providerPayload?.cancellationReason, "SUPERSEDED_BY_NEW_CHECKOUT");
});

test("flexible: retrying the same amount after the hosted window starts a new PhonePe order", async () => {
  const ctx = await flexibleContext(2);
  const first = await flexibleIntent(ctx, 10_000);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const firstIntentId = first.body.data.id;

  await Payment.updateOne(
    { schemeId: ctx.scheme._id, status: PaymentStatus.PENDING },
    { $set: { "providerPayload.phonePeInitiatedAt": new Date(Date.now() - 3 * 60_000).toISOString() } },
  );

  const retry = await flexibleIntent(ctx, 10_000);
  assert.equal(retry.status, 201, JSON.stringify(retry.body));
  assert.notEqual(retry.body.data.id, firstIntentId);
  assert.notEqual(retry.body.data.merchantOrderId, firstIntentId);

  const old = await PaymentIntent.findById(firstIntentId).lean();
  assert.equal(old.status, PaymentIntentStatus.EXPIRED);
  const superseded = await Payment.findOne({ schemeId: ctx.scheme._id, status: PaymentStatus.FAILED }).lean();
  assert.equal(superseded.providerPayload?.cancellationReason, "SUPERSEDED_BY_NEW_CHECKOUT");
});

test("flexible: abandoned checkouts do not use up maxPaymentsPerCycle", async () => {
  const ctx = await flexibleContext(2);
  const a = await flexibleIntent(ctx, 10_000);
  assert.equal(a.status, 201, JSON.stringify(a.body));
  const b = await flexibleIntent(ctx, 20_000);
  assert.equal(b.status, 201, JSON.stringify(b.body));

  const c = await flexibleIntent(ctx, 30_000);
  assert.equal(c.status, 201, JSON.stringify(c.body));

  const open = await PaymentIntent.find({ schemeId: ctx.scheme._id, status: PaymentIntentStatus.PENDING }).lean();
  assert.deepEqual(open.map((row) => row.amountPaise), [30_000]);
  const superseded = await Payment.find({ schemeId: ctx.scheme._id, status: PaymentStatus.FAILED }).lean();
  assert.equal(superseded.length, 2);
  for (const row of superseded) {
    assert.equal(row.providerPayload?.cancellationReason, "SUPERSEDED_BY_NEW_CHECKOUT");
  }
});
