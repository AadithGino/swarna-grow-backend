/**
 * Platform admin: optional PhonePe merchant per branch.
 *
 * - Saving the same merchant (same client id and environment) updates it in place, e.g. a new
 *   secret. Saving a different client id or environment retires the current account and creates a
 *   new one, so payments taken by the old merchant keep resolving to it.
 * - API credential changes are verified straight away. A verified account keeps its on/off state;
 *   a failed one is switched off, so new payments use the main account instead of failing.
 * - Switching on needs a verified account. Pausing keeps the credentials for older payments.
 */
import { AuditEntityType } from "../constants/enums.js";
import { AppError, errors } from "../lib/app-error.js";
import { createId } from "../lib/ids.js";
import { sealIntegrationSecret } from "../lib/crypto.js";
import { maskSecret } from "../lib/platform-dto.js";
import { auditPlatformMutation } from "../lib/platform-audit.js";
import {
  branchGatewayAccountUsable,
  branchGatewayAccounts,
  credentialsFromBranchGatewayAccount,
} from "../lib/phonepe-gateway-account.js";
import { invalidatePhonePeClientCache, phonePeProvider } from "../integrations/phonepe.provider.js";
import { Branch, Tenant } from "../models/index.js";

export const BranchGatewayStatus = Object.freeze({
  USES_MAIN: "USES_MAIN",
  NOT_VERIFIED: "NOT_VERIFIED",
  VERIFICATION_FAILED: "VERIFICATION_FAILED",
  READY: "READY",
  ACTIVE: "ACTIVE",
  PAUSED: "PAUSED",
});

function statusFor(row) {
  if (!row) return BranchGatewayStatus.USES_MAIN;
  if (branchGatewayAccountUsable(row)) return BranchGatewayStatus.ACTIVE;
  if (row.verificationStatus === "FAILED") return BranchGatewayStatus.VERIFICATION_FAILED;
  if (row.verificationStatus !== "VERIFIED") return BranchGatewayStatus.NOT_VERIFIED;
  return row.pausedAt ? BranchGatewayStatus.PAUSED : BranchGatewayStatus.READY;
}

function summaryFor(branch, row, retiredCount = 0) {
  return {
    branchId: branch._id,
    branchName: branch.name,
    branchCode: branch.code,
    branchActive: branch.active !== false,
    status: statusFor(row),
    takesNewPayments: branchGatewayAccountUsable(row),
    accountId: row?.accountId ?? null,
    clientIdMasked: maskSecret(row?.clientId),
    clientVersion: row?.clientVersion ?? null,
    environment: row?.environment ?? null,
    webhookConfigured: Boolean(row?.webhookUsername && row?.webhookPassword),
    verificationStatus: row?.verificationStatus ?? null,
    lastVerifiedAt: row?.verifiedAt ?? null,
    activatedAt: row?.activatedAt ?? null,
    pausedAt: row?.pausedAt ?? null,
    updatedAt: row?.updatedAt ?? null,
    previousAccounts: retiredCount,
  };
}

/** One entry per branch for the platform tenant page. Secrets never leave the server. */
export function branchGatewayAccountSummaries(tenantWithSecrets, branches = []) {
  const rows = branchGatewayAccounts(tenantWithSecrets);
  return branches.map((branch) => {
    const mine = rows.filter((row) => row.branchId === branch._id);
    const current = mine.find((row) => !row.retiredAt) ?? null;
    return summaryFor(branch, current, mine.filter((row) => row.retiredAt).length);
  });
}

async function loadContext(tenantId, branchId) {
  const tenant = await Tenant.findById(tenantId).select("+integrationSecrets").lean();
  if (!tenant) throw errors.notFound("Tenant");
  const branch = await Branch.findOne({ _id: branchId, tenantId }).lean();
  if (!branch) throw errors.notFound("Branch");
  const rows = branchGatewayAccounts(tenant).map((row) => ({ ...row }));
  const index = rows.findIndex((row) => row.branchId === branchId && !row.retiredAt);
  return { tenant, branch, rows, index, current: index >= 0 ? rows[index] : null };
}

async function writeRows(tenant, rows) {
  const result = await Tenant.updateOne(
    { _id: tenant._id, version: tenant.version ?? null },
    { $set: { "integrationSecrets.phonepeBranchAccounts": rows }, $inc: { version: 1 } },
  );
  if (!result.modifiedCount) {
    throw errors.conflict(
      "TENANT_CHANGED",
      "This jeweller's settings changed while you were saving. Reload and try again.",
    );
  }
  invalidatePhonePeClientCache(tenant._id);
}

async function responseFor(tenantId, branch) {
  const fresh = await Tenant.findById(tenantId).select("+integrationSecrets").lean();
  return branchGatewayAccountSummaries(fresh, [branch])[0];
}

/** Calls PhonePe with the row's credentials and records the outcome on the row (not saved). */
async function verifyRow(row, tenantId) {
  try {
    await phonePeProvider.verifyCredentials(credentialsFromBranchGatewayAccount(row), tenantId);
    row.verificationStatus = "VERIFIED";
    row.verifiedAt = new Date();
    return { verified: true };
  } catch (error) {
    row.verificationStatus = "FAILED";
    row.verifiedAt = undefined;
    row.active = false;
    return {
      verified: false,
      message: error instanceof AppError ? error.message : "PhonePe rejected these credentials.",
    };
  }
}

export async function saveBranchGatewayAccount(tenantId, branchId, body, req) {
  const { tenant, branch, rows, index, current } = await loadContext(tenantId, branchId);
  const now = new Date();
  const environment = body.environment ?? current?.environment ?? "PRODUCTION";
  const sameMerchant = Boolean(
    current && current.clientId === body.clientId && (current.environment ?? "PRODUCTION") === environment,
  );
  if (!sameMerchant) {
    const missing = ["clientSecret", "webhookUsername", "webhookPassword"].filter((field) => !body[field]);
    if (missing.length) {
      throw errors.validation(missing.map((field) => ({
        field,
        message: "Required when adding a new PhonePe merchant for this branch.",
      })));
    }
  }
  const before = current ? { ...current } : null;
  let row;
  if (sameMerchant) {
    row = { ...current };
  } else {
    if (current) rows[index] = { ...current, active: false, retiredAt: now, updatedAt: now };
    row = {
      accountId: createId("gwa"),
      branchId,
      provider: "PHONEPE",
      credentialVersion: 0,
      verificationStatus: "NOT_VERIFIED",
      active: false,
      createdAt: now,
    };
  }
  const apiCredentialsChanged = !sameMerchant
    || body.clientSecret !== undefined
    || (body.clientVersion != null && Number(body.clientVersion) !== Number(current?.clientVersion ?? 1));
  row.clientId = body.clientId;
  row.environment = environment;
  if (body.clientVersion != null) row.clientVersion = Number(body.clientVersion);
  row.clientVersion ??= 1;
  if (body.clientSecret !== undefined) row.clientSecret = sealIntegrationSecret(body.clientSecret);
  if (body.webhookUsername !== undefined) row.webhookUsername = body.webhookUsername;
  if (body.webhookPassword !== undefined) row.webhookPassword = sealIntegrationSecret(body.webhookPassword);
  row.updatedAt = now;

  let verification = null;
  if (apiCredentialsChanged) {
    row.credentialVersion = Number(row.credentialVersion ?? 0) + 1;
    verification = await verifyRow(row, tenantId);
  }
  if (sameMerchant) rows[index] = row;
  else rows.push(row);
  await writeRows(tenant, rows);
  await auditPlatformMutation({
    req,
    action: sameMerchant ? "PLATFORM_BRANCH_PAYMENT_GATEWAY_UPDATED" : "PLATFORM_BRANCH_PAYMENT_GATEWAY_ADDED",
    entityType: AuditEntityType.TENANT,
    entityId: tenantId,
    tenantId,
    before: before ? { branchId, account: before } : undefined,
    after: { branchId, account: row, retiredAccountId: !sameMerchant && current ? current.accountId : undefined },
  });
  return { ...(await responseFor(tenantId, branch)), verification };
}

export async function verifyBranchGatewayAccount(tenantId, branchId, req) {
  const { tenant, branch, rows, index, current } = await loadContext(tenantId, branchId);
  if (!current) throw errors.notFound("Branch payment account");
  const row = { ...current };
  const verification = await verifyRow(row, tenantId);
  row.updatedAt = new Date();
  rows[index] = row;
  await writeRows(tenant, rows);
  await auditPlatformMutation({
    req,
    action: verification.verified
      ? "PLATFORM_BRANCH_PAYMENT_GATEWAY_VERIFIED"
      : "PLATFORM_BRANCH_PAYMENT_GATEWAY_VERIFY_FAILED",
    entityType: AuditEntityType.TENANT,
    entityId: tenantId,
    tenantId,
    after: { branchId, accountId: row.accountId, verificationStatus: row.verificationStatus },
  });
  if (!verification.verified) {
    throw errors.business("INTEGRATION_VERIFY_FAILED", verification.message ?? "PhonePe rejected these credentials.");
  }
  return { ...(await responseFor(tenantId, branch)), verification };
}

export async function setBranchGatewayAccountActive(tenantId, branchId, active, req) {
  const { tenant, branch, rows, index, current } = await loadContext(tenantId, branchId);
  if (!current) throw errors.notFound("Branch payment account");
  if (active && current.verificationStatus !== "VERIFIED") {
    throw errors.business(
      "BRANCH_PAYMENT_ACCOUNT_NOT_VERIFIED",
      "Verify this branch's PhonePe account before switching it on.",
    );
  }
  if (Boolean(current.active) === Boolean(active)) return responseFor(tenantId, branch);
  const now = new Date();
  rows[index] = active
    ? { ...current, active: true, activatedAt: now, pausedAt: undefined, updatedAt: now }
    : { ...current, active: false, pausedAt: now, updatedAt: now };
  await writeRows(tenant, rows);
  await auditPlatformMutation({
    req,
    action: active ? "PLATFORM_BRANCH_PAYMENT_GATEWAY_ACTIVATED" : "PLATFORM_BRANCH_PAYMENT_GATEWAY_PAUSED",
    entityType: AuditEntityType.TENANT,
    entityId: tenantId,
    tenantId,
    before: { branchId, accountId: current.accountId, active: Boolean(current.active) },
    after: { branchId, accountId: current.accountId, active: Boolean(active) },
  });
  return responseFor(tenantId, branch);
}
