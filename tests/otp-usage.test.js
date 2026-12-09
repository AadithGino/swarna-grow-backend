import test from "node:test";
import assert from "node:assert/strict";
import { otpProvider } from "../src/integrations/otp.provider.js";
import { OtpDailyUsage, OtpEvent } from "../src/models/index.js";
import { flushOtpUsage, istDay, otpMobileHash, payerForPlan } from "../src/services/otp-usage/otp-usage-recorder.js";
import { resetTestDb, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";

test.before(async () => { await startTestDb(); });
test.after(async () => { await stopTestDb(); });
test.beforeEach(async () => { await resetTestDb(); });

const MOBILE = "+919888877766";

test("each OTP send is logged without the code or full number, and counted per day", async () => {
  const { tenant } = await seedTenantUser({ mobile: MOBILE });
  const sent = await otpProvider.send({ tenantId: tenant._id, tenantCode: "TESTCO", mobile: MOBILE, purpose: "LOGIN" });
  await flushOtpUsage();
  const event = await OtpEvent.findOne({ otpId: sent.otpId }).lean();
  assert.equal(event.outcome, "SENT");
  assert.equal(event.purpose, "LOGIN");
  assert.equal(event.tenantId, tenant._id);
  assert.equal(event.channel, "mock");
  assert.equal(event.payer, "NONE");
  assert.equal(event.mobileHash, otpMobileHash("9888877766"));
  assert.ok(!JSON.stringify(event).includes("9888877766"), "full number is never stored");
  assert.ok(!JSON.stringify(event).includes("123456"), "the code is never stored");
  assert.ok(event.expiresAt > new Date(Date.now() + 89 * 86_400_000));
  const daily = await OtpDailyUsage.findOne({ tenantKey: tenant._id, day: istDay() }).lean();
  assert.equal(daily.requested, 1);
  assert.equal(daily.sent, 1);
  assert.equal(daily.verified, 0);
});

test("a wrong code counts an attempt; the right one marks the send verified once", async () => {
  const { tenant } = await seedTenantUser({ mobile: MOBILE });
  const params = { tenantId: tenant._id, tenantCode: "TESTCO", mobile: MOBILE, purpose: "PASSWORD_RESET" };
  const sent = await otpProvider.send(params);
  assert.equal(await otpProvider.verify({ ...params, otp: "000000", otpId: sent.otpId }), false);
  assert.equal(await otpProvider.verify({ ...params, otp: "123456", otpId: sent.otpId }), true);
  await flushOtpUsage();
  const event = await OtpEvent.findOne({ otpId: sent.otpId }).lean();
  assert.equal(event.failedAttempts, 1);
  assert.ok(event.verifiedAt);
  const daily = await OtpDailyUsage.findOne({ tenantKey: tenant._id, purpose: "PASSWORD_RESET" }).lean();
  assert.equal(daily.verified, 1);
  assert.equal(daily.wrongAttempts, 1);
});

test("asking again too soon is logged as blocked, not as a sent SMS", async () => {
  const { tenant } = await seedTenantUser({ mobile: MOBILE });
  const params = { tenantId: tenant._id, tenantCode: "TESTCO", mobile: MOBILE, purpose: "LOGIN" };
  await otpProvider.send(params);
  await assert.rejects(otpProvider.send(params), (err) => err.code === "OTP_RESEND_COOLDOWN");
  await flushOtpUsage();
  const outcomes = (await OtpEvent.find({ tenantId: tenant._id }).sort({ createdAt: 1 }).lean()).map((e) => e.outcome);
  assert.deepEqual(outcomes, ["SENT", "COOLDOWN"]);
  const daily = await OtpDailyUsage.findOne({ tenantKey: tenant._id }).lean();
  assert.equal(daily.requested, 2);
  assert.equal(daily.sent, 1);
  assert.equal(daily.blocked, 1);
});

test("payer: the jeweller's own Message Central account vs the platform's", () => {
  assert.equal(payerForPlan({ channel: "message_central", tenantId: "t1" }), "TENANT");
  assert.equal(payerForPlan({ channel: "message_central", tenantId: null }), "PLATFORM");
  assert.equal(payerForPlan({ channel: "msg91" }), "PLATFORM");
  assert.equal(payerForPlan({ channel: "mock" }), "NONE");
});
