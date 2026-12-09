import test from "node:test";
import assert from "node:assert/strict";
import { sealIntegrationSecret } from "../src/lib/crypto.js";
import {
  MAIN_GATEWAY_ACCOUNT_KEY,
  accountKeyForBranch,
  branchGatewayAccountKey,
  credentialsForAccountKey,
  credentialsForGatewayRow,
  gatewayAccountKeyFilter,
  normalizeGatewayAccountKey,
  webhookCredentialSets,
} from "../src/lib/phonepe-gateway-account.js";

function tenantWith(branchAccounts) {
  return {
    _id: "ten_1",
    integrationSecrets: {
      phonepe: {
        clientId: "MAIN_CLIENT",
        clientSecret: sealIntegrationSecret("main-secret"),
        clientVersion: 1,
        webhookUsername: "mainhook",
        webhookPassword: sealIntegrationSecret("mainpass"),
        environment: "SANDBOX",
      },
      phonepeBranchAccounts: branchAccounts,
    },
  };
}

const verifiedActive = {
  accountId: "gwa_a1",
  branchId: "brn_a",
  clientId: "BRANCH_A",
  clientSecret: sealIntegrationSecret("branch-a-secret"),
  clientVersion: 2,
  webhookUsername: "ahook",
  webhookPassword: sealIntegrationSecret("apass"),
  environment: "SANDBOX",
  verificationStatus: "VERIFIED",
  active: true,
};

test("new payments use a branch account only when it is verified and active", () => {
  assert.equal(accountKeyForBranch(tenantWith([verifiedActive]), "brn_a"), "branch:brn_a:gwa_a1");
  assert.equal(accountKeyForBranch(tenantWith([verifiedActive]), "brn_b"), MAIN_GATEWAY_ACCOUNT_KEY);
  assert.equal(accountKeyForBranch(tenantWith([verifiedActive]), null), MAIN_GATEWAY_ACCOUNT_KEY);
  assert.equal(accountKeyForBranch(tenantWith([{ ...verifiedActive, active: false }]), "brn_a"), MAIN_GATEWAY_ACCOUNT_KEY);
  assert.equal(
    accountKeyForBranch(tenantWith([{ ...verifiedActive, verificationStatus: "NOT_VERIFIED" }]), "brn_a"),
    MAIN_GATEWAY_ACCOUNT_KEY,
  );
  assert.equal(accountKeyForBranch(tenantWith(undefined), "brn_a"), MAIN_GATEWAY_ACCOUNT_KEY);
});

test("stored keys resolve to their own merchant, decrypted", () => {
  const tenant = tenantWith([verifiedActive]);
  const main = credentialsForAccountKey(tenant, undefined);
  assert.equal(main.clientId, "MAIN_CLIENT");
  assert.equal(main.clientSecret, "main-secret");
  assert.equal(main.accountKey, "MAIN");
  const branch = credentialsForGatewayRow(tenant, { gatewayAccountKey: "branch:brn_a:gwa_a1" });
  assert.equal(branch.clientId, "BRANCH_A");
  assert.equal(branch.clientSecret, "branch-a-secret");
  assert.equal(branch.clientVersion, 2);
  assert.equal(branch.webhookPassword, "apass");
});

test("a paused branch account still resolves for older payments", () => {
  const tenant = tenantWith([{ ...verifiedActive, active: false }]);
  assert.equal(credentialsForAccountKey(tenant, "branch:brn_a:gwa_a1").clientId, "BRANCH_A");
});

test("a missing branch account never falls back to the main merchant", () => {
  assert.throws(
    () => credentialsForAccountKey(tenantWith([]), "branch:brn_a:gwa_a1"),
    (err) => err.code === "PAYMENT_GATEWAY_ACCOUNT_MISSING",
  );
});

test("unconfigured main account resolves to null as before", () => {
  assert.equal(credentialsForAccountKey({ integrationSecrets: {} }, "MAIN"), null);
});

test("webhook sets include main and every branch login", () => {
  const sets = webhookCredentialSets(tenantWith([verifiedActive, { ...verifiedActive, accountId: "gwa_b1", branchId: "brn_b", active: false, webhookUsername: "bhook" }]));
  assert.deepEqual(sets.map((s) => s.accountKey), ["MAIN", "branch:brn_a:gwa_a1", "branch:brn_b:gwa_b1"]);
  assert.equal(sets[1].webhookUsername, "ahook");
});

test("key helpers", () => {
  assert.equal(normalizeGatewayAccountKey(""), "MAIN");
  assert.equal(branchGatewayAccountKey({ branchId: "brn_x", accountId: "gwa_1" }), "branch:brn_x:gwa_1");
  assert.deepEqual(gatewayAccountKeyFilter(null), { $in: ["MAIN", null, ""] });
  assert.equal(gatewayAccountKeyFilter("branch:brn_x:gwa_1"), "branch:brn_x:gwa_1");
});

test("a retired account is not used for new payments but still resolves for old ones", () => {
  const retired = { ...verifiedActive, retiredAt: new Date() };
  const current = { ...verifiedActive, accountId: "gwa_a2", clientId: "BRANCH_A_NEW" };
  const tenant = tenantWith([retired, current]);
  assert.equal(accountKeyForBranch(tenant, "brn_a"), "branch:brn_a:gwa_a2");
  assert.equal(credentialsForAccountKey(tenant, "branch:brn_a:gwa_a1").clientId, "BRANCH_A");
  assert.equal(credentialsForAccountKey(tenant, "branch:brn_a:gwa_a2").clientId, "BRANCH_A_NEW");
  assert.equal(accountKeyForBranch(tenantWith([retired]), "brn_a"), MAIN_GATEWAY_ACCOUNT_KEY);
});
