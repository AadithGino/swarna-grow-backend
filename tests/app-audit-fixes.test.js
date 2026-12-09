import test from "node:test";
import assert from "node:assert/strict";
import { createId } from "../src/lib/ids.js";
import { Payment, Scheme, Tenant } from "../src/models/index.js";
import { PaymentPattern, PaymentStatus, SchemeStatus, ValueBasis } from "../src/constants/enums.js";
import { listPaymentsForApp } from "../src/services/customer-app.service.js";
import { mapHomeSchemeCard } from "../src/lib/customer-scheme-detail-dto.js";
import { paymentIntentPollDto, paymentPollStatusDto, tenantBrandingDto } from "../src/lib/customer-app-dto.js";
import { tenantSettingsBrandingPatchBody } from "../src/validators/admin-mutation.validators.js";
import { resetTestDb, seedCustomer, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";

test.before(async () => {
  await startTestDb();
});
test.after(async () => {
  await stopTestDb();
});
test.beforeEach(async () => {
  await resetTestDb();
});

function baseScheme(overrides = {}) {
  return {
    _id: "scheme_1",
    enrollmentNumber: "ENR-1",
    planSnapshot: { name: "Plan" },
    valueBasis: ValueBasis.CASH,
    paymentPattern: PaymentPattern.FIXED,
    status: SchemeStatus.ACTIVE,
    startDate: "2026-01-01",
    maturityDate: "2026-12-31",
    installments: [],
    ...overrides,
  };
}

test("home card canRedeem uses the exact flag when present, else matured status", () => {
  assert.equal(mapHomeSchemeCard(baseScheme({ status: SchemeStatus.MATURED })).canRedeem, true);
  assert.equal(mapHomeSchemeCard(baseScheme({ status: SchemeStatus.ACTIVE })).canRedeem, false);
  assert.equal(
    mapHomeSchemeCard(baseScheme({ status: SchemeStatus.MATURED, actions: { canRedeem: false } })).canRedeem,
    false,
  );
});

test("payment status receipt carries gold credited and rate only for gold payments", () => {
  const link = { _id: "link_1", status: "PAID" };
  const gold = { _id: "pay_1", status: "SUCCESS", receiptNumber: "R1", paidAt: new Date(), weightMg: 412, ratePerGramPaise: 724_000 };
  const cash = { _id: "pay_2", status: "SUCCESS", receiptNumber: "R2", paidAt: new Date() };
  const goldDto = paymentPollStatusDto({ link, payment: gold, scheme: null });
  assert.equal(goldDto.receipt.goldCreditedMg, 412);
  assert.equal(goldDto.receipt.goldRatePaise, 724_000);
  const cashDto = paymentIntentPollDto({ intent: { _id: "pi_1", status: "SUCCEEDED" }, payment: cash, scheme: null });
  assert.equal(cashDto.receipt.receiptNumber, "R2");
  assert.equal("goldCreditedMg" in cashDto.receipt, false);
});

test("tenant branding sends design and store card fields with safe defaults", () => {
  const plain = tenantBrandingDto({ code: "T1", name: "Shop", branding: {} });
  assert.equal(plain.customerAppDesign, "DEFAULT");
  assert.equal(plain.storeAddress, null);
  assert.equal(plain.whatsappNumber, null);
  const full = tenantBrandingDto({
    code: "T2",
    name: "Shop",
    address: { line1: "12 MG Road", city: "Kochi", state: "Kerala", pincode: "682016" },
    branding: { customerAppDesign: "PORTAL", storeHours: "10am to 8pm", storeMapUrl: "https://maps.example/x", whatsappNumber: "+919800000000" },
  });
  assert.equal(full.customerAppDesign, "PORTAL");
  assert.equal(full.storeAddress, "12 MG Road, Kochi, Kerala 682016");
  assert.equal(full.storeHours, "10am to 8pm");
  assert.equal(full.whatsappNumber, "+919800000000");
});

test("branding patch accepts the new fields and rejects a non-https map link", () => {
  assert.equal(
    tenantSettingsBrandingPatchBody.safeParse({ expectedVersion: 1, customerAppDesign: "PORTAL", storeHours: "10 to 8", whatsappNumber: "+91 98000 00000" }).success,
    true,
  );
  assert.equal(tenantSettingsBrandingPatchBody.safeParse({ expectedVersion: 1, storeMapUrl: "http://maps" }).success, false);
  assert.equal(tenantSettingsBrandingPatchBody.safeParse({ expectedVersion: 1, customerAppDesign: "OTHER" }).success, false);
});

test("payments summary counts this year's payments across all pages", async () => {
  const { tenant, branch } = await seedTenantUser();
  const customer = await seedCustomer({ tenantId: tenant._id, branchId: branch._id });
  const scheme = await Scheme.create({ ...baseScheme({ _id: createId("scheme") }), tenantId: tenant._id, branchId: branch._id, customerId: customer._id, planId: createId("plan") });
  const thisYear = new Date().getFullYear();
  const rows = [
    { amount: 10_000, at: new Date(`${thisYear}-01-15T10:00:00+05:30`) },
    { amount: 20_000, at: new Date(`${thisYear}-01-16T10:00:00+05:30`) },
    { amount: 30_000, at: new Date(`${thisYear}-01-17T10:00:00+05:30`) },
    { amount: 99_000, at: new Date(`${thisYear - 1}-12-31T10:00:00+05:30`) },
  ];
  for (const [index, row] of rows.entries()) {
    await Payment.create({
      _id: createId("payment"),
      tenantId: tenant._id,
      branchId: branch._id,
      schemeId: scheme._id,
      customerId: customer._id,
      receiptNumber: `R-${index}`,
      amountPaise: row.amount,
      allocatedAmountPaise: row.amount,
      status: PaymentStatus.SUCCESS,
      mode: "CASH",
      source: "CUSTOMER_APP",
      paidAt: row.at,
    });
  }
  const auth = { id: customer._id, tenantId: tenant._id, branchId: branch._id };
  const page = await listPaymentsForApp({ auth, query: { limit: "1" } });
  assert.equal(page.data.length, 1);
  assert.equal(page.meta.summary.paidThisYearPaise, 60_000);
  assert.equal(page.meta.summary.paidThisYearCount, 3);
  assert.ok(await Tenant.exists({ _id: tenant._id }));
});

test("digital gold terms returns the active publication's text, or empty when none", async () => {
  const { getCustomerDigitalMetalsTerms } = await import("../src/services/digital-metals.service.js");
  const { DigitalMetalTermsPublication } = await import("../src/models/digital-metals.models.js");
  const { tenant } = await seedTenantUser();
  const none = await getCustomerDigitalMetalsTerms({ tenant: { operations: {} }, auth: { tenantId: tenant._id } });
  assert.equal(none.termsVersion, null);
  assert.equal(none.content, "");
  await DigitalMetalTermsPublication.create({
    tenantId: tenant._id,
    termsVersion: "v2",
    contentHash: "hash-v2",
    contentSnapshot: "Gold is held in your name.",
    publishedAt: new Date(),
  });
  const terms = await getCustomerDigitalMetalsTerms({
    tenant: { operations: { digitalMetalsTermsVersion: "v2" } },
    auth: { tenantId: tenant._id },
  });
  assert.equal(terms.termsVersion, "v2");
  assert.equal(terms.content, "Gold is held in your name.");
  assert.equal(terms.contentHash, "hash-v2");
});

test("customer ticket categories accept the app's values, including digital gold and shop orders", async () => {
  const { grievanceBody } = await import("../src/validators/common.validators.js");
  const base = { subject: "Need help please", description: "Something about my account here." };
  for (const category of ["PAYMENT", "SCHEME_RULE", "KYC", "REDEMPTION", "DIGITAL_GOLD", "SHOP_ORDER", "OTHER"]) {
    assert.equal(grievanceBody.safeParse({ ...base, category }).success, true, category);
  }
  assert.equal(grievanceBody.safeParse({ ...base, category: "SCHEME" }).success, false);
});

test("nominee keeps date of birth, same-address and notes apart from the address", async () => {
  const { setNominee } = await import("../src/services/customer.service.js");
  const { nomineeBody } = await import("../src/validators/common.validators.js");
  const { tenant, branch, user } = await seedTenantUser();
  const customer = await seedCustomer({ tenantId: tenant._id, branchId: branch._id });
  const body = nomineeBody.parse({
    name: "Asha Gino",
    relationship: "SPOUSE",
    dateOfBirth: "1995-04-12",
    sameAddressAsCustomer: true,
    notes: "Call before visiting",
    expectedVersion: customer.version,
  });
  const req = { params: { customerId: customer._id }, scope: { tenantId: tenant._id }, body, auth: { id: user?._id ?? "u", tenantId: tenant._id }, headers: {}, ip: "127.0.0.1" };
  const saved = await setNominee(req);
  assert.equal(saved.nominee.dateOfBirth, "1995-04-12");
  assert.equal(saved.nominee.sameAddressAsCustomer, true);
  assert.equal(saved.nominee.notes, "Call before visiting");
  assert.equal(saved.nominee.address, undefined);
  const legacy = nomineeBody.parse({ name: "Asha Gino", relationship: "SPOUSE", notes: "12 MG Road", expectedVersion: saved.version });
  const again = await setNominee({ ...req, body: legacy });
  assert.equal(again.nominee.address, "12 MG Road");
});

test("notifications page older items with a before cursor", async () => {
  const { listNotifications } = await import("../src/services/customer-app.service.js");
  const { Message } = await import("../src/models/index.js");
  const { tenant, branch } = await seedTenantUser();
  const customer = await seedCustomer({ tenantId: tenant._id, branchId: branch._id });
  for (let i = 0; i < 4; i++) {
    const row = await Message.create({
      tenantId: tenant._id,
      customerId: customer._id,
      channel: "PUSH",
      type: "SCHEME_JOINED",
      status: "SENT",
      templateParams: { note: `n${i}` },
    });
    await Message.collection.updateOne({ _id: row._id }, { $set: { createdAt: new Date(Date.UTC(2026, 0, 1 + i)) } });
  }
  const auth = { id: customer._id, tenantId: tenant._id };
  const first = await listNotifications({ ...auth, limit: 2 });
  assert.ok(first.items.length >= 1);
  const older = await listNotifications({ ...auth, limit: 50, before: new Date(Date.UTC(2026, 0, 3)).toISOString() });
  for (const item of older.items) assert.ok(new Date(item.createdAt) < new Date(Date.UTC(2026, 0, 3)));
});
