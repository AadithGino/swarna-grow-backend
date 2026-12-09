import test from "node:test";
import assert from "node:assert/strict";
import { PaymentMode, PaymentStatus } from "../src/constants/enums.js";
import { Payment, SettlementRun, Tenant } from "../src/models/index.js";
import { createId } from "../src/lib/ids.js";
import { sealIntegrationSecret } from "../src/lib/crypto.js";
import {
  listGatewayAccounts,
  runDailyGatewaySettlementForTenant,
  uploadGatewaySettlementStatement,
} from "../src/services/gateway-settlement.service.js";
import { SettlementRunStatus } from "../src/models/gateway-settlement.models.js";
import { resetTestDb, seedTenantUser, startTestDb, stopTestDb } from "./helpers/db.js";

test.before(async () => { await startTestDb(); });
test.after(async () => { await stopTestDb(); });
test.beforeEach(async () => { await resetTestDb(); });

const DAY = "2026-11-20";

function req(tenantId, body = {}, query = {}) {
  return { auth: { tenantId, id: "usr_test" }, body, query };
}

async function seed() {
  const { tenant, branch } = await seedTenantUser();
  const branchKey = `branch:${branch._id}:gwa_1`;
  await Tenant.updateOne({ _id: tenant._id }, {
    $set: {
      "integrationSecrets.phonepeBranchAccounts": [{
        accountId: "gwa_1",
        branchId: branch._id,
        clientId: "BRANCH_CLIENT",
        clientSecret: sealIntegrationSecret("secret-1"),
        verificationStatus: "VERIFIED",
        active: true,
      }],
    },
  });
  const capture = (amountPaise, providerTransactionId, gatewayAccountKey) => Payment.create({
    _id: createId("payment"),
    tenantId: tenant._id,
    branchId: branch._id,
    schemeId: createId("scheme"),
    customerId: createId("customer"),
    receiptNumber: `RCP-${providerTransactionId}`,
    amountPaise,
    mode: PaymentMode.ONLINE_GATEWAY,
    status: PaymentStatus.SUCCESS,
    source: "CUSTOMER_APP",
    providerTransactionId,
    ...(gatewayAccountKey ? { gatewayAccountKey } : {}),
    paidAt: new Date(`${DAY}T10:00:00+05:30`),
  });
  await capture(50_000, "tx-main-legacy", null);
  await capture(30_000, "tx-main", "MAIN");
  await capture(70_000, "tx-branch", branchKey);
  return { tenant, branch, branchKey };
}

test("each account's statement is checked only against that account's payments", async () => {
  const { tenant, branchKey } = await seed();
  await uploadGatewaySettlementStatement(req(tenant._id, {
    businessDate: DAY,
    items: [
      { providerTransactionId: "tx-main-legacy", settledAmountPaise: 50_000 },
      { providerTransactionId: "tx-main", settledAmountPaise: 30_000 },
    ],
  }));
  await uploadGatewaySettlementStatement(req(tenant._id, {
    businessDate: DAY,
    gatewayAccountKey: branchKey,
    items: [{ providerTransactionId: "tx-branch", settledAmountPaise: 70_000 }],
  }));
  const main = await runDailyGatewaySettlementForTenant({ tenantId: tenant._id, businessDate: DAY });
  const branch = await runDailyGatewaySettlementForTenant({ tenantId: tenant._id, businessDate: DAY, gatewayAccountKey: branchKey });
  assert.equal(main.outcome, SettlementRunStatus.MATCHED);
  assert.equal(branch.outcome, SettlementRunStatus.MATCHED);
  const runs = await SettlementRun.find({ tenantId: tenant._id, businessDate: DAY }).lean();
  assert.equal(runs.length, 2);
  assert.equal(runs.find((row) => row.gatewayAccountKey === branchKey).expectedCapturePaise, 70_000);
  assert.equal(runs.find((row) => row.gatewayAccountKey === "MAIN").expectedCapturePaise, 80_000);
});

test("a branch payment in the main statement is reported as a mismatch", async () => {
  const { tenant } = await seed();
  await uploadGatewaySettlementStatement(req(tenant._id, {
    businessDate: DAY,
    items: [{ providerTransactionId: "tx-branch", settledAmountPaise: 70_000 }],
  }));
  const main = await runDailyGatewaySettlementForTenant({ tenantId: tenant._id, businessDate: DAY });
  assert.equal(main.outcome, SettlementRunStatus.MISMATCH);
});

test("statements can only be uploaded for the jeweller's own accounts", async () => {
  const { tenant } = await seed();
  await assert.rejects(
    uploadGatewaySettlementStatement(req(tenant._id, {
      businessDate: DAY,
      gatewayAccountKey: "branch:brn_other:gwa_x",
      items: [{ providerTransactionId: "tx", settledAmountPaise: 1 }],
    })),
    (err) => err.code === "SETTLEMENT_ACCOUNT_UNKNOWN",
  );
});

test("the account list offers the main account and each branch account, without secrets", async () => {
  const { tenant, branch, branchKey } = await seed();
  const accounts = await listGatewayAccounts(req(tenant._id));
  assert.deepEqual(accounts.map((row) => row.gatewayAccountKey), ["MAIN", branchKey]);
  assert.equal(accounts[1].branchName, branch.name);
  assert.equal(JSON.stringify(accounts).includes("secret"), false);
});
