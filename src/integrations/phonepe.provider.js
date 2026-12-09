import {
  CallbackType,
  CreateSdkOrderRequest,
  Env,
  RefundRequest,
  ResourceNotFound,
  StandardCheckoutClient,
  StandardCheckoutPayRequest,
} from "@phonepe-pg/pg-sdk-node";
import { env } from "../config/env.js";
import { AppError, errors } from "../lib/app-error.js";
import { sha256, unseal } from "../lib/crypto.js";
import {
  resolveMockOrderStatus,
  resolveMockRefundInit,
  resolveMockRefundStatus,
} from "../lib/phonepe-provider-test-hooks.js";
import { phonePeSdkWebGatewayUrl } from "../lib/phonepe-gateway-url.js";

const CLIENT_CACHE_MAX = 64;
/** @type {Map<string, StandardCheckoutClient>} */
const clientCache = new Map();

export function phonePeClientCacheKey(credentials, tenantId) {
  if (!tenantId) {
    throw new AppError(
      "PHONEPE_TENANT_CONTEXT_REQUIRED",
      "tenantId is required for PhonePe SDK client cache keys.",
      500,
    );
  }
  const version = credentials?.credentialVersion ?? credentials?.clientVersion ?? 1;
  const clientId = credentials?.clientId ?? "unknown";
  const environment = credentials?.environment ?? env.PHONEPE_ENV;
  const secretFingerprint = credentials?.clientSecret
    ? sha256(String(credentials.clientSecret)).slice(0, 16)
    : "none";
  return `${tenantId}:${clientId}:${environment}:v${version}:s${secretFingerprint}`;
}

export function invalidatePhonePeClientCache(tenantId) {
  if (!tenantId) {
    clientCache.clear();
    return;
  }
  for (const key of [...clientCache.keys()]) {
    if (key.startsWith(`${tenantId}:`)) clientCache.delete(key);
  }
}

function cacheClient(cacheKey, client) {
  if (clientCache.size >= CLIENT_CACHE_MAX) {
    const oldest = clientCache.keys().next().value;
    clientCache.delete(oldest);
  }
  clientCache.set(cacheKey, client);
  applyPhonePeClientTimeout(client);
  return client;
}

export function applyPhonePeClientTimeout(client) {
  const timeoutMs = env.PHONEPE_REQUEST_TIMEOUT_MS ?? 20_000;
  const axios =
    client?.httpClient
    ?? client?._httpClient
    ?? client?.apiClient
    ?? client?.client
    ?? client?._client;
  if (axios?.defaults) axios.defaults.timeout = timeoutMs;
  if (axios?.interceptors?.request && !axios.__swarnagrowTimeoutHook) {
    axios.interceptors.request.use((config) => {
      config.timeout ??= timeoutMs;
      return config;
    });
    axios.__swarnagrowTimeoutHook = true;
  }
}

function isRestrictedModeValidationError(error) {
  const message = String(error?.message ?? error ?? "").toLowerCase();
  return (
    message.includes("payment mode")
    || message.includes("not supported")
    || message.includes("invalid payment")
    || message.includes("restricted")
  );
}

function looksSealed(value) {
  if (!value || typeof value !== "string") return false;
  const parts = value.split(".");
  if (parts.length !== 3) return false;
  const [iv, tag, encrypted] = parts;
  return (
    iv.length === 16
    && tag.length === 22
    && encrypted.length > 0
    && [iv, tag, encrypted].every((part) => /^[A-Za-z0-9_-]+$/.test(part))
  );
}

function unsealOrRaw(value) {
  if (!value) return value;
  const raw = String(value);
  if (!looksSealed(raw)) {
    // Backward compatibility: some older/manual configs were stored plaintext.
    return raw;
  }
  try {
    return unseal(raw);
  } catch (error) {
    throw new AppError(
      "INTEGRATION_SECRET_DECRYPT_FAILED",
      "PhonePe credentials could not be decrypted. Re-save the integration secrets in tenant settings.",
      422,
      { cause: error?.message ?? "decrypt_failed" },
    );
  }
}

/** Decrypts a stored PhonePe secret (plaintext legacy values pass through). */
export function unsealPhonePeSecret(value) {
  return unsealOrRaw(value);
}

export function resolvePhonePeCredentials(tenant) {
  const config = tenant?.integrationSecrets?.phonepe;
  if (!config?.clientId || !config?.clientSecret) return null;
  return {
    clientId: config.clientId,
    clientSecret: unsealOrRaw(config.clientSecret),
    clientVersion: Number(config.clientVersion ?? 1),
    credentialVersion: Number(config.credentialVersion ?? 1),
    environment: config.environment ?? env.PHONEPE_ENV,
    webhookUsername: config.webhookUsername ?? "",
    webhookPassword: config.webhookPassword
      ? unsealOrRaw(config.webhookPassword)
      : "",
  };
}

export function getClientFor(credentials, tenantId) {
  const { clientId, clientSecret, clientVersion, environment } = credentials;
  const cacheKey = phonePeClientCacheKey(credentials, tenantId);
  if (clientCache.has(cacheKey)) return clientCache.get(cacheKey);
  const sdkEnv = environment === "PRODUCTION" ? Env.PRODUCTION : Env.SANDBOX;
  const client = new StandardCheckoutClient(
    clientId,
    clientSecret,
    Number(clientVersion),
    sdkEnv,
  );
  return cacheClient(cacheKey, client);
}

function assertLiveCredentials(credentials) {
  if (!credentials?.clientId || !credentials?.clientSecret) {
    throw new AppError(
      "PAYMENT_GATEWAY_NOT_CONFIGURED",
      "PhonePe client credentials are not configured for this tenant.",
      422,
    );
  }
}

function rethrowPhonePeProviderError(error) {
  if (error instanceof AppError) throw error;
  const type = String(error?.type ?? error?.name ?? "");
  const status = Number(error?.httpStatusCode ?? error?.status ?? 0);
  if (type === "UnauthorizedAccess" || status === 401) {
    throw new AppError(
      "PAYMENT_GATEWAY_NOT_CONFIGURED",
      "PhonePe rejected the merchant credentials.",
      422,
    );
  }
  if (type === "TooManyRequests" || status === 429) {
    throw errors.dependency("PhonePe is rate-limiting requests. Wait a moment and try again.");
  }
  if (type === "ServerError" || status >= 500) {
    throw errors.dependency("PhonePe is temporarily unavailable. Try again in a minute.");
  }
  throw errors.dependency("Payment provider initiation failed.");
}

const PHONEPE_UPI_FLOW_SET = new Set(["INTENT", "COLLECT", "QR"]);

function normalizeUpiFlows(flows) {
  if (!Array.isArray(flows)) return [];
  return flows
    .map((item) => String(item).trim().toUpperCase())
    .filter((item) => PHONEPE_UPI_FLOW_SET.has(item));
}

/**
 * Hosted standard checkout: PhonePe’s unrestricted `pay()` often surfaces **intent-only**
 * (app tiles) in **WebViews** and omits **COLLECT** (enter UPI ID / VPA).
 * Merging **INTENT + COLLECT + QR** in `paymentModeConfig` nudges the hosted page to
 * include VPA entry where the merchant supports it. Unknown / legacy merchants: fall back.
 */
function hostedStandardUpiFlows(upiFlowsFromEnv) {
  const fromEnv = normalizeUpiFlows(upiFlowsFromEnv);
  const merged = [...new Set([...fromEnv, "INTENT", "COLLECT", "QR"])];
  return merged.length ? merged : ["INTENT", "COLLECT", "QR"];
}

function withRestrictedUpiModes(request, { upiApps = [], upiFlows = ["INTENT"] } = {}) {
  const apps = Array.isArray(upiApps)
    ? upiApps.map((item) => String(item).trim().toLowerCase()).filter(Boolean)
    : [];
  const flows = normalizeUpiFlows(upiFlows);
  request.paymentFlow ??= {};
  request.paymentFlow.paymentModeConfig = {
    version: "V2",
    enabledPaymentModes: [
      {
        type: "UPI",
        flows: flows.length ? flows : ["INTENT"],
        ...(apps.length ? { apps } : {}),
      },
    ],
  };
  return request;
}

export async function submitPhonePeCheckoutPayment(
  client,
  {
    merchantOrderId,
    amountPaise,
    redirectUrl,
    preferUpiIntentOnly = false,
    upiApps = env.PHONEPE_UPI_APPS,
    upiFlows = env.PHONEPE_UPI_FLOWS,
  },
) {
  const standardRequest = StandardCheckoutPayRequest.builder()
    .merchantOrderId(merchantOrderId)
    .amount(amountPaise)
    .redirectUrl(redirectUrl)
    .build();
  if (!preferUpiIntentOnly) {
    const hostedFlows = hostedStandardUpiFlows(upiFlows);
    const hostedRequest = withRestrictedUpiModes(
      StandardCheckoutPayRequest.builder()
        .merchantOrderId(merchantOrderId)
        .amount(amountPaise)
        .redirectUrl(redirectUrl)
        .build(),
      { upiApps, upiFlows: hostedFlows },
    );
    try {
      return await client.pay(hostedRequest);
    } catch (error) {
      if (!isRestrictedModeValidationError(error)) throw error;
      return client.pay(standardRequest);
    }
  }
  const intentRequest = withRestrictedUpiModes(
    StandardCheckoutPayRequest.builder()
      .merchantOrderId(merchantOrderId)
      .amount(amountPaise)
      .redirectUrl(redirectUrl)
      .build(),
    { upiApps, upiFlows },
  );
  try {
    return await client.pay(intentRequest);
  } catch (error) {
    if (!isRestrictedModeValidationError(error)) throw error;
    throw new AppError(
      "PHONEPE_UPI_CHECKOUT_UNAVAILABLE",
      "UPI-only checkout could not be created with the configured payment modes. Standard checkout was not attempted because UPI-only mode is enabled.",
      422,
      { merchantOrderId, reason: error?.message ?? String(error) },
    );
  }
}

export const phonePeProvider = {
  async createPayment({
    merchantOrderId,
    amountPaise,
    redirectUrl,
    credentials,
    tenantId,
    preferUpiIntentOnly = false,
    upiApps = env.PHONEPE_UPI_APPS,
    upiFlows = env.PHONEPE_UPI_FLOWS,
  }) {
    if (env.PROVIDER_MODE === "mock") {
      return {
        providerOrderId: `mock_${merchantOrderId}`,
        redirectUrl: `${redirectUrl}?mock=success`,
        status: "PENDING",
      };
    }
    assertLiveCredentials(credentials);
    const client = getClientFor(credentials, tenantId);
    try {
      const response = await submitPhonePeCheckoutPayment(client, {
        merchantOrderId,
        amountPaise,
        redirectUrl,
        preferUpiIntentOnly,
        upiApps,
        upiFlows,
      });
      return {
        providerOrderId: response.orderId,
        redirectUrl: response.redirectUrl,
        status: response.state,
        expireAt: response.expireAt,
      };
    } catch (error) {
      rethrowPhonePeProviderError(error);
    }
  },

  async createSdkOrder({ merchantOrderId, amountPaise, redirectUrl, credentials, tenantId }) {
    if (env.PROVIDER_MODE === "mock") {
      return {
        providerOrderId: `mock_${merchantOrderId}`,
        token: `mock-token-${merchantOrderId}`,
        status: "PENDING",
      };
    }
    assertLiveCredentials(credentials);
    const client = getClientFor(credentials, tenantId);
    try {
      const request = CreateSdkOrderRequest.StandardCheckoutBuilder()
        .merchantOrderId(merchantOrderId)
        .amount(amountPaise)
        .redirectUrl(redirectUrl)
        .build();
      const response = await client.createSdkOrder(request);
      const phonePeEnvironment = credentials?.environment ?? env.PHONEPE_ENV;
      return {
        providerOrderId: response.orderId,
        token: response.token,
        gatewayUrl: phonePeSdkWebGatewayUrl(response.token, phonePeEnvironment),
        status: response.state,
        expireAt: response.expireAt,
      };
    } catch (error) {
      rethrowPhonePeProviderError(error);
    }
  },

  async getOrderStatus(merchantOrderId, credentials, tenantId) {
    if (env.PROVIDER_MODE === "mock") {
      const id = String(merchantOrderId ?? "");
      const hooked = resolveMockOrderStatus(id);
      if (hooked) return hooked;
      return {
        state: "PENDING",
        merchantOrderId: id,
        amount: 0,
        orderId: `mock_order_${id}`,
        paymentDetails: [],
      };
    }
    assertLiveCredentials(credentials);
    const client = getClientFor(credentials, tenantId);
    return client.getOrderStatus(merchantOrderId);
  },

  async initiateRefund({
    merchantRefundId,
    originalMerchantOrderId,
    amountPaise,
    credentials,
    tenantId,
  }) {
    if (env.PROVIDER_MODE === "mock") {
      const hooked = resolveMockRefundInit(merchantRefundId, {
        merchantRefundId,
        originalMerchantOrderId,
        amountPaise,
      });
      if (hooked !== undefined) return hooked;
      return {
        refundId: merchantRefundId,
        state: "PENDING",
        amount: amountPaise,
      };
    }
    assertLiveCredentials(credentials);
    const client = getClientFor(credentials, tenantId);
    const request = RefundRequest.builder()
      .merchantRefundId(merchantRefundId)
      .originalMerchantOrderId(originalMerchantOrderId)
      .amount(amountPaise)
      .build();
    return client.refund(request);
  },

  async getRefundStatus({ merchantRefundId, originalMerchantOrderId, credentials, tenantId }) {
    if (env.PROVIDER_MODE === "mock") {
      const id = String(merchantRefundId);
      const hooked = resolveMockRefundStatus(id);
      if (hooked) return hooked;
      return { state: "PENDING", merchantRefundId: id, amount: 0 };
    }
    assertLiveCredentials(credentials);
    const client = getClientFor(credentials, tenantId);
    if (typeof client.getRefundStatus !== "function") {
      throw new AppError(
        "REFUND_STATUS_UNSUPPORTED",
        "PhonePe refund status lookup is not available in this SDK version.",
        501,
      );
    }
    return client.getRefundStatus(merchantRefundId, originalMerchantOrderId);
  },

  verifyCallback(rawBody, authorizationHeader, credentials, tenantId) {
    const raw = Buffer.isBuffer(rawBody) ? rawBody.toString() : String(rawBody ?? "");
    if (env.PROVIDER_MODE === "mock") {
      if (!credentials.webhookUsername || !credentials.webhookPassword) {
        throw new AppError(
          "WEBHOOK_CREDENTIALS_MISSING",
          "PhonePe webhook username and password are not configured.",
          422,
        );
      }
      const expected = `Basic ${Buffer.from(
        `${credentials.webhookUsername}:${credentials.webhookPassword}`,
      ).toString("base64")}`;
      if (String(authorizationHeader ?? "").trim() !== expected) {
        throw new AppError("WEBHOOK_SIGNATURE_INVALID", "Invalid webhook signature.", 401);
      }
      try {
        return JSON.parse(raw);
      } catch {
        throw new AppError("WEBHOOK_PAYLOAD_INVALID", "Invalid webhook payload.", 400);
      }
    }
    assertLiveCredentials(credentials);
    if (!credentials.webhookUsername || !credentials.webhookPassword) {
      throw new AppError(
        "WEBHOOK_CREDENTIALS_MISSING",
        "PhonePe webhook username and password are not configured.",
        422,
      );
    }
    const client = getClientFor(credentials, tenantId);
    return client.validateCallback(
      credentials.webhookUsername,
      credentials.webhookPassword,
      authorizationHeader ?? "",
      raw,
    );
  },

  async verifyCredentials(credentials, tenantId) {
    if (env.PROVIDER_MODE === "mock") return { verified: true, mode: "mock" };
    assertLiveCredentials(credentials);
    const probeId = `verify_${Date.now()}`;
    try {
      await phonePeProvider.getOrderStatus(probeId, credentials, tenantId);
      return { verified: true };
    } catch (error) {
      if (error instanceof ResourceNotFound) return { verified: true };
      throw error;
    }
  },
};

/** True when PhonePe answered that it has no order with this merchant order id (SDK ResourceNotFound). */
export function isPhonePeOrderNotFound(error) {
  return error instanceof ResourceNotFound;
}

export function callbackTypeKey(type) {
  if (typeof type === "string") return type;
  return CallbackType[type] ?? String(type);
}

export function isPhonePeCheckoutCompleted(type) {
  const key = callbackTypeKey(type);
  return key === "CHECKOUT_ORDER_COMPLETED" || key === "PG_ORDER_COMPLETED";
}

export function isPhonePeCheckoutFailed(type) {
  const key = callbackTypeKey(type);
  return key === "CHECKOUT_ORDER_FAILED" || key === "PG_ORDER_FAILED";
}

export function isPhonePeTransactionAttemptFailed(type) {
  const key = callbackTypeKey(type);
  return (
    key === "CHECKOUT_TRANSACTION_ATTEMPT_FAILED"
    || key === "PG_TRANSACTION_ATTEMPT_FAILED"
  );
}

export function isPhonePeRefundCallback(type) {
  const key = callbackTypeKey(type);
  return (
    key === "PG_REFUND_COMPLETED"
    || key === "PG_REFUND_FAILED"
    || key === "PG_REFUND_ACCEPTED"
  );
}

export function phonePeCallbackReference(payload = {}) {
  return payload.originalMerchantOrderId ?? payload.merchantOrderId ?? null;
}

export function phonePeCallbackTransactionId(payload = {}) {
  const details = Array.isArray(payload.paymentDetails) ? payload.paymentDetails : [];
  const completed = details.find((row) => row?.state === "COMPLETED") ?? details[0];
  return completed?.transactionId ?? null;
}
