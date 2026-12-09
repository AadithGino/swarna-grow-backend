/**
 * Which PhonePe merchant account a payment uses.
 *
 * Every tenant has a MAIN account (integrationSecrets.phonepe). A branch may have its own
 * account (integrationSecrets.phonepeBranchAccounts) so its online money settles to its own bank.
 *
 * - New payments: `accountKeyForBranch` picks the branch account only when it is verified and
 *   active; otherwise MAIN.
 * - Anything after initiation (status, reconcile, expiry, refunds) uses the key stored on the
 *   payment row through `credentialsForAccountKey`. That never falls back to another account:
 *   asking the wrong merchant about an order returns "not found", which could fail a paid order.
 */
import { AppError } from "./app-error.js";
import { Tenant } from "../models/index.js";
import { resolvePhonePeCredentials, unsealPhonePeSecret } from "../integrations/phonepe.provider.js";
import { env } from "../config/env.js";

export const MAIN_GATEWAY_ACCOUNT_KEY = "MAIN";
const BRANCH_PREFIX = "branch:";

/** Key stored on payments: "branch:<branchId>:<accountId>". */
export function branchGatewayAccountKey(row) {
  return `${BRANCH_PREFIX}${row.branchId}:${row.accountId}`;
}

/** Older rows have no key; they were all taken by the main account. */
export function normalizeGatewayAccountKey(key) {
  const value = String(key ?? "").trim();
  return value || MAIN_GATEWAY_ACCOUNT_KEY;
}

export function parseGatewayAccountKey(key) {
  const value = normalizeGatewayAccountKey(key);
  if (!value.startsWith(BRANCH_PREFIX)) return { main: true, branchId: null, accountId: null };
  const [branchId, accountId] = value.slice(BRANCH_PREFIX.length).split(":");
  return { main: false, branchId: branchId || null, accountId: accountId || null };
}

export function branchGatewayAccounts(tenant) {
  const rows = tenant?.integrationSecrets?.phonepeBranchAccounts;
  return Array.isArray(rows) ? rows : [];
}

/** The branch's current account (not retired), if any. */
export function findBranchGatewayAccount(tenant, branchId) {
  if (!branchId) return null;
  return branchGatewayAccounts(tenant).find((row) => row?.branchId === branchId && !row.retiredAt) ?? null;
}

export function findGatewayAccountById(tenant, accountId) {
  if (!accountId) return null;
  return branchGatewayAccounts(tenant).find((row) => row?.accountId === accountId) ?? null;
}

function hasClientCredentials(row) {
  return Boolean(row?.clientId && row?.clientSecret);
}

/** A branch account takes new payments only when it is complete, verified and switched on. */
export function branchGatewayAccountUsable(row) {
  return Boolean(
    row && !row.retiredAt && row.active === true && row.verificationStatus === "VERIFIED" && hasClientCredentials(row),
  );
}

/** Account key for a new payment belonging to `branchId` (null/undefined branch → MAIN). */
export function accountKeyForBranch(tenant, branchId) {
  const row = findBranchGatewayAccount(tenant, branchId);
  return branchGatewayAccountUsable(row) ? branchGatewayAccountKey(row) : MAIN_GATEWAY_ACCOUNT_KEY;
}

export function credentialsFromBranchGatewayAccount(row) {
  if (!hasClientCredentials(row)) return null;
  return {
    clientId: row.clientId,
    clientSecret: unsealPhonePeSecret(row.clientSecret),
    clientVersion: Number(row.clientVersion ?? 1),
    credentialVersion: Number(row.credentialVersion ?? 1),
    environment: row.environment ?? env.PHONEPE_ENV,
    webhookUsername: row.webhookUsername ?? "",
    webhookPassword: row.webhookPassword ? unsealPhonePeSecret(row.webhookPassword) : "",
    accountKey: branchGatewayAccountKey(row),
  };
}

/**
 * Credentials for a stored account key. MAIN may be unconfigured (returns null, as before).
 * A branch key whose account is missing or incomplete throws: never ask a different merchant.
 * Paused and retired branch accounts still resolve, so older payments can be checked and refunded.
 */
export function credentialsForAccountKey(tenant, key) {
  const normalized = normalizeGatewayAccountKey(key);
  if (normalized === MAIN_GATEWAY_ACCOUNT_KEY) {
    const main = resolvePhonePeCredentials(tenant);
    return main ? { ...main, accountKey: MAIN_GATEWAY_ACCOUNT_KEY } : null;
  }
  const { accountId } = parseGatewayAccountKey(normalized);
  const row = findGatewayAccountById(tenant, accountId);
  const credentials = credentialsFromBranchGatewayAccount(row);
  if (!credentials) {
    throw new AppError(
      "PAYMENT_GATEWAY_ACCOUNT_MISSING",
      "The PhonePe account that took this payment is no longer configured. Restore the branch account before checking or refunding it.",
      422,
      { gatewayAccountKey: normalized },
    );
  }
  return credentials;
}

/** Credentials for a row that stores `gatewayAccountKey` (Payment, ecommerce payment attempt). */
export function credentialsForGatewayRow(tenant, row) {
  return credentialsForAccountKey(tenant, row?.gatewayAccountKey);
}

export async function loadTenantWithGatewaySecrets(tenantId) {
  return Tenant.findById(tenantId).select("+integrationSecrets").lean();
}

/** Picks the account for a new payment and returns it with its credentials (null when MAIN is unset). */
export async function gatewayAccountForNewPayment(tenantId, branchId, { tenant } = {}) {
  const row = tenant ?? (await loadTenantWithGatewaySecrets(tenantId));
  const accountKey = accountKeyForBranch(row, branchId);
  return { accountKey, credentials: credentialsForAccountKey(row, accountKey), tenant: row };
}

/** Every webhook login the tenant has: MAIN first, then each branch account (paused and retired too). */
export function webhookCredentialSets(tenant) {
  const sets = [];
  const main = resolvePhonePeCredentials(tenant);
  if (main) sets.push({ ...main, accountKey: MAIN_GATEWAY_ACCOUNT_KEY });
  for (const row of branchGatewayAccounts(tenant)) {
    let credentials;
    try {
      credentials = credentialsFromBranchGatewayAccount(row);
    } catch {
      // A row whose secrets cannot be decrypted cannot verify a webhook; skip it.
      continue;
    }
    if (credentials?.webhookUsername && credentials?.webhookPassword) sets.push(credentials);
  }
  return sets;
}

/** Stored-row filter for one account; MAIN also matches rows written before keys existed. */
export function gatewayAccountKeyFilter(key) {
  const normalized = normalizeGatewayAccountKey(key);
  if (normalized === MAIN_GATEWAY_ACCOUNT_KEY) {
    return { $in: [MAIN_GATEWAY_ACCOUNT_KEY, null, ""] };
  }
  return normalized;
}

/** Online store: a pickup order or booking belongs to its pickup branch; delivery uses MAIN. */
export function storeGatewayBranchId({ fulfilmentMode, pickupBranchId } = {}) {
  if (!pickupBranchId) return null;
  if (fulfilmentMode && fulfilmentMode !== "BRANCH_PICKUP") return null;
  return pickupBranchId;
}

/**
 * Stamps the account on an ecommerce payment attempt before PhonePe is called (a retried
 * attempt keeps its key) and returns that account's credentials.
 */
export async function gatewayCredentialsForStoreAttempt(tenant, attempt, branchId) {
  const { EcommercePaymentAttempt } = await import("../models/index.js");
  let accountKey = attempt?.gatewayAccountKey;
  if (!accountKey && attempt?._id) {
    accountKey = accountKeyForBranch(tenant, branchId);
    await EcommercePaymentAttempt.updateOne(
      { _id: attempt._id, tenantId: attempt.tenantId, gatewayAccountKey: { $in: [null, ""] } },
      { $set: { gatewayAccountKey: accountKey } },
    );
    const fresh = await EcommercePaymentAttempt.findById(attempt._id).select("gatewayAccountKey").lean();
    accountKey = fresh?.gatewayAccountKey ?? accountKey;
  }
  return credentialsForAccountKey(tenant, accountKey);
}

/**
 * Like credentialsForGatewayRow, but a missing branch account returns null. Callers already treat
 * null as "cannot ask PhonePe now" (retry later / not configured), never as a failed payment.
 */
export function credentialsForGatewayRowOrNull(tenant, row) {
  try {
    return credentialsForGatewayRow(tenant, row);
  } catch (error) {
    if (error?.code === "PAYMENT_GATEWAY_ACCOUNT_MISSING") return null;
    throw error;
  }
}

/**
 * Null-safe credentials for a stored Payment or ecommerce attempt. Callers sometimes hold a row
 * loaded with a narrow field list; when it carries no key the key is read from the database,
 * so a branch payment is never checked against the main merchant by accident.
 */
export async function storedGatewayCredentialsOrNull(tenant, row, modelName) {
  let key = row?.gatewayAccountKey;
  if (!key && row?._id && modelName) {
    const models = await import("../models/index.js");
    const model = models[modelName];
    // Native read: only the key is needed, and it must not pass through query hooks or stubs.
    const fresh = model
      ? await model.collection.findOne({ _id: row._id }, { projection: { gatewayAccountKey: 1 } })
      : null;
    key = fresh?.gatewayAccountKey;
  }
  return credentialsForGatewayRowOrNull(tenant, { gatewayAccountKey: key });
}
