import { Tenant } from "../models/index.js";
import { sendSuccess } from "../lib/response.js";
import { phonePeProvider } from "../integrations/phonepe.provider.js";
import { webhookCredentialSets } from "../lib/phonepe-gateway-account.js";
import { getQueue } from "../queues/index.js";
import { AppError } from "../lib/app-error.js";
import { phonePeWebhookEventIdentityCandidates } from "../lib/phonepe-webhook-identity.js";
import { assertWebhookTenantReceivable } from "../lib/webhook-tenant-guard.js";
import {
  persistPhonePeVerifiedWebhook,
  persistWebhookSignatureFailure,
} from "../services/webhook-event.service.js";
import {
  normalizePhonePeCallbackBody,
  phonePeAuthorizationMatches,
  resolveSharedPhonePeWebhookCredentials,
  resolveTenantIdForPhonePeCallback,
} from "../lib/phonepe-shared-webhook.js";

async function enqueueWebhookJob(event, jobName) {
  if (!event) return;
  await getQueue("webhooks")?.add(
    jobName,
    { webhookEventId: event._id },
    { jobId: event._id, attempts: 5, backoff: { type: "exponential", delay: 5000 } },
  );
}

function verifyWithAnyAccount(raw, authorization, credentialSets, tenantId) {
  if (!credentialSets.length) {
    throw new AppError("WEBHOOK_CREDENTIALS_MISSING", "PhonePe webhook username and password are not configured.", 422);
  }
  let lastError;
  for (const credentials of credentialSets) {
    try {
      return phonePeProvider.verifyCallback(raw, authorization, credentials, tenantId);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

export const phonepe = async (req, res) => {
  await assertWebhookTenantReceivable(req.params.tenantId);
  const tenant = await Tenant.findById(req.params.tenantId).select("+integrationSecrets").lean();
  const raw = req.rawBody;
  const authorization = req.headers.authorization ?? req.headers.Authorization;
  // Branch merchants share the tenant's webhook URL; accept the login of any of the tenant's accounts.
  const credentialSets = webhookCredentialSets(tenant);
  let callback;
  try {
    callback = verifyWithAnyAccount(raw, authorization, credentialSets, req.params.tenantId);
  } catch {
    await persistWebhookSignatureFailure({
      tenantId: req.params.tenantId,
      provider: "PHONEPE",
      rawBody: raw,
      signatureHeader: authorization,
      clientIp: req.ip,
    });
    throw new AppError("WEBHOOK_SIGNATURE_INVALID", "Invalid webhook signature.", 401);
  }

  const payload = { type: callback.type, payload: callback.payload };
  const { primary: providerEventId, aliases: identityAliases, semanticKey } = phonePeWebhookEventIdentityCandidates({
    tenantId: req.params.tenantId,
    type: callback.type,
    payload: callback.payload,
    rawBody: raw,
  });
  const event = await persistPhonePeVerifiedWebhook({
    tenantId: req.params.tenantId,
    provider: "PHONEPE",
    providerEventId,
    identityAliases,
    semanticKey,
    signatureHeader: authorization,
    rawBody: raw,
    payload,
  });
  await enqueueWebhookJob(event, "phonepe");
  sendSuccess(res, { received: true, eventId: event?._id ?? null });
};

/**
 * One PhonePe sandbox webhook for every jeweller on the shared merchant.
 * PhonePe allows a single URL, a short username, and a password of at most 20 characters.
 * The callback's merchant order id selects the tenant.
 */
export const phonepeShared = async (req, res) => {
  const raw = req.rawBody;
  const authorization = req.headers.authorization ?? req.headers.Authorization;
  const credentials = await resolveSharedPhonePeWebhookCredentials();
  if (!credentials || !phonePeAuthorizationMatches(authorization, credentials.username, credentials.password)) {
    throw new AppError("WEBHOOK_SIGNATURE_INVALID", "Invalid webhook signature.", 401);
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw ?? ""));
  } catch {
    throw new AppError("WEBHOOK_PAYLOAD_INVALID", "Invalid webhook payload.", 400);
  }
  const callback = normalizePhonePeCallbackBody(parsed);
  if (!callback) {
    throw new AppError("WEBHOOK_PAYLOAD_INVALID", "Unsupported PhonePe webhook event.", 400);
  }
  const tenantId = await resolveTenantIdForPhonePeCallback(callback.payload);
  if (!tenantId) {
    throw new AppError("WEBHOOK_UNMATCHED", "No jeweller matched this PhonePe order.", 404);
  }
  await assertWebhookTenantReceivable(tenantId);
  const payload = { type: callback.type, payload: callback.payload };
  const { primary: providerEventId, aliases: identityAliases, semanticKey } = phonePeWebhookEventIdentityCandidates({
    tenantId,
    type: callback.type,
    payload: callback.payload,
    rawBody: raw,
  });
  const event = await persistPhonePeVerifiedWebhook({
    tenantId,
    provider: "PHONEPE",
    providerEventId,
    identityAliases,
    semanticKey,
    signatureHeader: authorization,
    rawBody: raw,
    payload,
  });
  await enqueueWebhookJob(event, "phonepe");
  sendSuccess(res, { received: true, eventId: event?._id ?? null, tenantId });
};
