/**
 * Nakshatra Jewellers — wipe every customer, enrolment and payment record, then seed the
 * Gold Purchase Plan (6 free months from ₹100, 5 months capped at the free-phase average).
 * Keeps the tenant, branches, staff logins, gold rates and PhonePe / Message Central setup.
 *
 * Dry run (counts only):  node --env-file=.env scripts/reset-nakshatra-gold-purchase-plan.js
 * Apply:                  node --env-file=.env scripts/reset-nakshatra-gold-purchase-plan.js --apply
 * Store address + phone only (no wipe):  add --address-only
 *
 * --apply writes a full EJSON backup of everything it deletes to .tmp-ops/backups/ first.
 */
import fs from "node:fs";
import path from "node:path";
import mongoose from "mongoose";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { createId } from "../src/lib/ids.js";
import { normalizePlanFinancialRules } from "../src/lib/plan-amount-normalize.js";
import { validateCompletePlan } from "../src/lib/plan-merge.js";
import { assertFeatureEntitled } from "../src/lib/tenant-limits.js";
import { Branch, SchemePlan, Tenant, User } from "../src/models/index.js";
import {
  NAKSHATRA_GOLD_PURCHASE_TERMS,
  buildNakshatraGoldPurchasePlan,
} from "./lib/nakshatra-gold-purchase-plan.js";

const CODE = "NAKSHATRA";
const APPLY = process.argv.includes("--apply");
const ADDRESS_ONLY = process.argv.includes("--address-only");

const STORE_PHONE = "+917353916916";
const STORE_ADDRESS = { line1: "A.J Plaza, B.M Road", city: "Hassan", state: "Karnataka", pincode: "573201" };

async function applyStoreContact(tenantId) {
  await Tenant.updateOne(
    { _id: tenantId },
    { $set: { supportNumber: STORE_PHONE, address: STORE_ADDRESS }, $inc: { version: 1 } },
  );
  const { state: _state, ...branchAddress } = STORE_ADDRESS;
  await Branch.updateOne(
    { tenantId, isHeadOffice: true },
    { $set: { address: branchAddress, contactNumber: STORE_PHONE, mobile: STORE_PHONE }, $inc: { version: 1 } },
  );
  console.log(`  store contact: ${STORE_ADDRESS.line1}, ${STORE_ADDRESS.city}, ${STORE_ADDRESS.state} ${STORE_ADDRESS.pincode} · ${STORE_PHONE}`);
}

const TENANT_SCOPED = [
  "customers",
  "schemes",
  "payments",
  "paymentintents",
  "paymentlinks",
  "ledgerentries",
  "enrolmentoperations",
  "schemeplans",
  "messages",
  "otpevents",
  "otpdailyusages",
  "outboxevents",
  "pushdevicedeliveries",
  "reminderdailyquotas",
  "settlementruns",
  "staffnotifications",
  "alerts",
  "grievances",
  "idempotencyrecords",
  "webhookevents",
];
const CUSTOMER_AUDIT_ENTITY_TYPES = ["CUSTOMER", "SCHEME", "PAYMENT", "MESSAGE", "GRIEVANCE", "PLAN", "REDEMPTION"];
const COUNTER_SUFFIX = /:(customer|scheme|receipt|grievance|redemption)(:|$)/;

function filtersFor(tenantId) {
  return {
    ...Object.fromEntries(TENANT_SCOPED.map((name) => [name, { tenantId }])),
    sessions: { tenantId, customerId: { $exists: true, $ne: null } },
    deviceregistrations: { tenantId, principalType: { $regex: /^customer$/i } },
    auditevents: { tenantId, entityType: { $in: CUSTOMER_AUDIT_ENTITY_TYPES } },
  };
}

async function tenantCounters(db, tenantId) {
  const rows = await db.collection("counters").find({ _id: { $regex: `^${tenantId}:` } }).toArray();
  return rows.filter((row) => COUNTER_SUFFIX.test(String(row._id)));
}

async function main() {
  await connectDatabase();
  const db = mongoose.connection.db;
  const tenant = await Tenant.findOne({ code: CODE }).lean();
  if (!tenant) throw new Error(`Tenant ${CODE} not found.`);
  const tenantId = tenant._id;
  const owner = await User.findOne({ tenantId, role: "TENANT_OWNER" }).select("_id").lean();
  if (!owner) throw new Error(`Tenant ${CODE} has no owner user.`);

  if (ADDRESS_ONLY) {
    if (APPLY) await applyStoreContact(tenantId);
    else console.log(`Would set store contact to ${Object.values(STORE_ADDRESS).join(", ")} · ${STORE_PHONE}`);
    return;
  }

  const filters = filtersFor(tenantId);
  const counters = await tenantCounters(db, tenantId);
  console.log(`\n${APPLY ? "APPLY" : "DRY RUN"} · ${CODE} (${tenantId})\n`);
  for (const [name, filter] of Object.entries(filters)) {
    const n = await db.collection(name).countDocuments(filter);
    if (n) console.log(`  delete ${name}: ${n}`);
  }
  console.log(`  reset counters: ${counters.map((row) => row._id.split(":").slice(1).join(":")).join(", ") || "none"}`);

  const planBody = buildNakshatraGoldPurchasePlan();
  normalizePlanFinancialRules(planBody);
  const validated = validateCompletePlan(planBody);
  console.log(`  seed plan: ${validated.code} — ${validated.displayName}`);

  if (!APPLY) {
    console.log("\nNothing changed. Re-run with --apply to back up, wipe and seed.\n");
    return;
  }

  const backupDir = path.resolve(".tmp-ops/backups");
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = {
    tenant: await db.collection("tenants").findOne({ _id: tenantId }, { projection: { integrationSecrets: 0 } }),
    counters,
  };
  for (const [name, filter] of Object.entries(filters)) {
    backup[name] = await db.collection(name).find(filter).toArray();
  }
  const backupPath = path.join(backupDir, `nakshatra-before-reset-${stamp}.ejson`);
  fs.writeFileSync(backupPath, mongoose.mongo.BSON.EJSON.stringify(backup, null, 1, { relaxed: false }));
  console.log(`\nBackup written: ${backupPath}`);

  for (const [name, filter] of Object.entries(filters)) {
    const { deletedCount } = await db.collection(name).deleteMany(filter);
    if (deletedCount) console.log(`  deleted ${name}: ${deletedCount}`);
  }
  if (counters.length) {
    await db.collection("counters").deleteMany({ _id: { $in: counters.map((row) => row._id) } });
  }

  await Tenant.updateOne(
    { _id: tenantId },
    {
      $set: {
        "featureFlags.flexibleScheme": true,
        "subscription.planFeaturesSnapshot.flexibleScheme": true,
        "subscription.featureOverrides.flexibleScheme": true,
        "operations.termsAndConditions": NAKSHATRA_GOLD_PURCHASE_TERMS,
      },
    },
  );
  assertFeatureEntitled(await Tenant.findById(tenantId).lean(), "flexibleScheme");
  await applyStoreContact(tenantId);

  const plan = await SchemePlan.create({
    _id: createId("plan"),
    tenantId,
    ...validated,
    createdBy: owner._id,
  });

  const left = {};
  for (const [name, filter] of Object.entries(filters)) {
    const n = await db.collection(name).countDocuments(name === "schemeplans" ? { tenantId, _id: { $ne: plan._id } } : filter);
    if (n) left[name] = n;
  }
  console.log(`\nSeeded plan ${plan._id} · ${plan.code} · ${plan.displayName}`);
  console.log(Object.keys(left).length ? `Leftovers: ${JSON.stringify(left)}` : "No customer, enrolment or payment records remain.");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase());
