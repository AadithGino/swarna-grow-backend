import test, { mock } from "node:test";
import mongoose from "mongoose";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import JSZip from "jszip";
import ExcelJS from "exceljs";
import { Customer, Payment } from "../src/models/index.js";
import { createId } from "../src/lib/ids.js";
import { buildTenantBackup, columnHeader, removeWorkDir } from "../src/services/data-backup/build-backup.js";
import { BACKUP_DATASETS, SENSITIVE_FIELD, datasetColumns } from "../src/services/data-backup/datasets.js";
import { resetTestDb, seedCustomer, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";

test.before(async () => { await startTestDb(); });
test.after(async () => { await stopTestDb(); });
test.beforeEach(async () => { await resetTestDb(); });

async function seed() {
  const { tenant, branch } = await seedTenantUser();
  const other = await seedTenantUser({ mobile: "+919000000002" });
  const customer = await seedCustomer({ tenantId: tenant._id, branchId: branch._id, name: "Lakshmi" });
  await Customer.updateOne({ _id: customer._id }, { $set: { passwordHash: "should-not-leak", "kyc.numberMasked": "XXXX-1234" } });
  await seedCustomer({ tenantId: other.tenant._id, branchId: other.branch._id, name: "Other shop customer", mobile: "+918800000099" });
  await Payment.create({
    _id: createId("payment"),
    tenantId: tenant._id,
    branchId: branch._id,
    schemeId: createId("scheme"),
    customerId: customer._id,
    receiptNumber: "RCP-1",
    amountPaise: 512_550,
    mode: "ONLINE_GATEWAY",
    status: "SUCCESS",
    source: "CUSTOMER_APP",
    providerPayload: { secretish: "raw-gateway-data" },
    paidAt: new Date("2026-12-01T05:00:00Z"),
  });
  return { tenant };
}

async function openZip(zipPath) {
  return JSZip.loadAsync(await fsp.readFile(zipPath));
}

test("the zip holds Excel, one JSON per dataset, a manifest and a readme", async () => {
  const { tenant } = await seed();
  const result = await buildTenantBackup({ tenant, now: new Date("2026-12-08T00:00:00Z") });
  try {
    assert.equal(result.fileName, `SwarnaGrow-backup-${tenant.code}-2026-12-08.zip`);
    const zip = await openZip(result.zipPath);
    const names = Object.keys(zip.files);
    assert.ok(names.includes("data.xlsx"));
    assert.ok(names.includes("manifest.json"));
    assert.ok(names.includes("README.txt"));
    for (const dataset of BACKUP_DATASETS) assert.ok(names.includes(`json/${dataset.key}.json`), dataset.key);
    const manifest = JSON.parse(await zip.file("manifest.json").async("string"));
    assert.equal(manifest.datasets.find((row) => row.key === "customers").rows, 1);
    assert.equal(result.rowCounts.payments, 1);
    assert.ok(result.sizeBytes > 0);
  } finally {
    await removeWorkDir(result.workDir);
  }
});

test("only this jeweller's data, with secrets and raw gateway data left out", async () => {
  const { tenant } = await seed();
  const result = await buildTenantBackup({ tenant });
  try {
    const zip = await openZip(result.zipPath);
    const customers = JSON.parse(await zip.file("json/customers.json").async("string"));
    assert.deepEqual(customers.map((row) => row.name), ["Lakshmi"]);
    assert.equal(customers[0].kyc.numberMasked, "XXXX-1234");
    const everything = (await Promise.all(Object.values(zip.files).filter((f) => f.name.endsWith(".json")).map((f) => f.async("string")))).join("\n");
    assert.equal(everything.includes("should-not-leak"), false);
    assert.equal(everything.includes("raw-gateway-data"), false);
    assert.equal(everything.includes("Other shop customer"), false);
    const staff = JSON.parse(await zip.file("json/staff.json").async("string"));
    assert.ok(staff.length >= 1);
    assert.equal(JSON.stringify(staff).includes("passwordHash"), false);
  } finally {
    await removeWorkDir(result.workDir);
  }
});

test("Excel sheets show rupees and leave sensitive columns out", async () => {
  const { tenant } = await seed();
  const result = await buildTenantBackup({ tenant });
  try {
    const zip = await openZip(result.zipPath);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await zip.file("data.xlsx").async("nodebuffer"));
    assert.equal(workbook.worksheets.length, BACKUP_DATASETS.length);
    const payments = workbook.getWorksheet("Payments");
    const headers = payments.getRow(1).values.filter(Boolean);
    assert.ok(headers.includes("amount (₹)"));
    assert.equal(headers.some((h) => /provider ?payload/i.test(String(h))), false);
    const amountCol = headers.indexOf("amount (₹)") + 1;
    assert.equal(payments.getRow(2).getCell(amountCol).value, 5125.5);
    const customerHeaders = workbook.getWorksheet("Customers").getRow(1).values.filter(Boolean);
    assert.equal(customerHeaders.some((h) => /password|fcm/i.test(String(h))), false);
  } finally {
    await removeWorkDir(result.workDir);
  }
});

test("no dataset column can carry a password, token, OTP or sealed value", () => {
  for (const dataset of BACKUP_DATASETS) {
    for (const column of datasetColumns(dataset)) assert.equal(SENSITIVE_FIELD.test(column), false, `${dataset.key}.${column}`);
  }
  assert.equal(columnHeader("weightMg"), "weight (g)");
});

test("backups never sort in memory and read from a replica when there is one", async () => {
  const { tenant } = await seed();
  const sorts = mock.method(mongoose.Query.prototype, "sort");
  const reads = mock.method(mongoose.Query.prototype, "read");
  const result = await buildTenantBackup({ tenant });
  try {
    assert.equal(sorts.mock.callCount(), 0);
    assert.ok(reads.mock.calls.length >= BACKUP_DATASETS.length);
    assert.ok(reads.mock.calls.every((call) => call.arguments[0] === "secondaryPreferred"));
    assert.equal(result.rowCounts.customers, 1);
  } finally {
    sorts.mock.restore();
    reads.mock.restore();
    await removeWorkDir(result.workDir);
  }
});
