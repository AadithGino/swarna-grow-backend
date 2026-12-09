import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createApp } from "../src/app.js";
import { AuditEvent, Tenant } from "../src/models/index.js";
import { resetTestDb, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";
import { seedPlatformAdminToken } from "./helpers/platform-mutation-happy-paths.js";
import { sanitizeLegalHtml } from "../src/lib/html-sanitize.js";

const app = createApp();
test.before(async () => { await startTestDb(); });
test.after(async () => { await stopTestDb(); });
test.beforeEach(async () => { await resetTestDb(); });

let idem = 0;
const key = () => `legal-${Date.now()}-${idem += 1}`;
const publicPage = (code, kind) => request(app).get(`/api/v1/public/legal/${code}/${kind}`);
async function platformToken() {
  const t = await seedPlatformAdminToken(app);
  return typeof t === "string" ? t : t.token;
}
const save = (token, tenantId, body) =>
  request(app)
    .put(`/api/v1/platform/tenants/${tenantId}/legal-pages`)
    .set("authorization", `Bearer ${token}`)
    .set("x-idempotency-key", key())
    .send(body);

test("template follows operations toggles", async () => {
  const { tenant } = await seedTenantUser();
  await Tenant.updateOne({ _id: tenant._id }, { $set: { "operations.schemesEnabled": true, "operations.ecommerceEnabled": false, "operations.kycMandatory": true } });
  const res = await publicPage(tenant.code.toLowerCase(), "terms");
  assert.equal(res.status, 200);
  assert.equal(res.body.data.source, "TEMPLATE");
  assert.match(res.body.data.html, /Gold savings schemes/);
  assert.match(res.body.data.html, /KYC/);
  assert.doesNotMatch(res.body.data.html, /Online store/);

  await Tenant.updateOne({ _id: tenant._id }, { $set: { "operations.schemesEnabled": false } });
  const off = await publicPage(tenant.code, "terms");
  assert.doesNotMatch(off.body.data.html, /Gold savings schemes/);

  const privacy = await publicPage(tenant.code, "privacy");
  assert.equal(privacy.status, 200);
  assert.match(privacy.body.data.html, /Privacy Policy/);
});

test("platform custom HTML replaces the template and is sanitized", async () => {
  const { tenant } = await seedTenantUser();
  const token = await platformToken();
  const res = await save(token, tenant._id, {
    terms: { customEnabled: true, customHtml: "<h1>Shop terms</h1><p onclick=\"x()\">Hello<script>alert(1)</script></p><a href=\"javascript:alert(1)\">bad</a>" },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.terms.activeSource, "CUSTOM");
  assert.equal(res.body.data.privacy.activeSource, "TEMPLATE");

  const page = await publicPage(tenant.code, "terms");
  assert.equal(page.body.data.source, "CUSTOM");
  assert.match(page.body.data.html, /Shop terms/);
  assert.doesNotMatch(page.body.data.html, /script|onclick|javascript:/i);
  assert.doesNotMatch(page.body.data.html, /Gold savings schemes/);

  const audit = await AuditEvent.findOne({ action: "PLATFORM_TENANT_LEGAL_PAGES_UPDATED", entityId: tenant._id }).lean();
  assert.ok(audit);

  const off = await save(token, tenant._id, { terms: { customEnabled: false } });
  assert.equal(off.body.data.terms.activeSource, "TEMPLATE");
  assert.match(off.body.data.terms.customHtml, /Shop terms/, "draft is kept when switched off");
});

test("cannot switch custom on with empty HTML", async () => {
  const { tenant } = await seedTenantUser();
  const token = await platformToken();
  const res = await save(token, tenant._id, { privacy: { customEnabled: true, customHtml: "<p> </p>" } });
  assert.equal(res.status, 422);
});

test("unknown code, bad kind and demo tenants are 404", async () => {
  const { tenant } = await seedTenantUser();
  assert.equal((await publicPage("NOPE123", "terms")).status, 404);
  assert.notEqual((await publicPage(tenant.code, "refund")).status, 200);
  await Tenant.updateOne({ _id: tenant._id }, { $set: { isDemo: true } });
  assert.equal((await publicPage(tenant.code, "terms")).status, 404);
});

test("sanitizer keeps structure and safe links only", () => {
  const out = sanitizeLegalHtml('<h2 style="x">A</h2><ul><li><a href="https://x.in">ok</a></li></ul><iframe src="//e"></iframe><a href=" jav&#x61;script:1">b</a><table><tr><td colspan="2">c</td></tr></table>');
  assert.equal(out.includes("<h2>A</h2>"), true);
  assert.match(out, /<a href="https:\/\/x\.in" rel="noopener noreferrer nofollow" target="_blank">ok<\/a>/);
  assert.doesNotMatch(out, /iframe|javascript|style=/i);
  assert.match(out, /<td colspan="2">c<\/td>/);
});
