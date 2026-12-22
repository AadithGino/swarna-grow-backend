import { z } from "zod";

const booleanString = z
  .string()
  .default("false")
  .transform((value) => value === "true");
const csvString = z
  .string()
  .default("")
  .transform((value) =>
    value
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  );
const upiFlowsString = z
  .string()
  .default("INTENT")
  .transform((value) => {
    const allowed = new Set(["INTENT", "COLLECT", "QR"]);
    const parsed = value
      .split(",")
      .map((item) => item.trim().toUpperCase())
      .filter((item) => allowed.has(item));
    return parsed.length ? parsed : ["INTENT"];
  });

const boundedInt = (min, max, fallback) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

export function fcmEnvConfigured(source) {
  const projectId = String(source.FCM_PROJECT_ID ?? "").trim();
  const raw = String(source.FCM_SERVICE_ACCOUNT_JSON ?? "").trim();
  if (!projectId || !raw) return false;
  try {
    const parsed = JSON.parse(raw);
    return Boolean(parsed?.client_email && parsed?.private_key);
  } catch {
    return false;
  }
}

export const SECRET_DEFAULTS = Object.freeze({
  JWT_ACCESS_SECRET: "REPLACE_ME_JWT_ACCESS_SECRET_DO_NOT_SHIP",
  JWT_REFRESH_SECRET: "REPLACE_ME_JWT_REFRESH_SECRET_DO_NOT_SHIP",
  INTEGRATION_ENCRYPTION_KEY: "REPLACE_ME_INTEGRATION_ENCRYPTION_KEY!!",
  SEED_PLATFORM_PASSWORD: "REPLACE_ME_SEED_PLATFORM_PASSWORD",
});

const REQUIRED_PRODUCTION_SECRETS = Object.keys(SECRET_DEFAULTS);

/** Map common AWS_* ops names onto S3_* fields expected by the app. */
export function normalizeStorageEnvAliases(source = process.env) {
  const env = { ...source };
  const apply = (target, ...aliases) => {
    if (String(env[target] ?? "").trim()) return;
    for (const key of aliases) {
      const value = String(env[key] ?? "").trim();
      if (value) {
        env[target] = value;
        return;
      }
    }
  };
  apply("S3_REGION", "AWS_REGION");
  apply("S3_BUCKET", "AWS_S3_BUCKET", "AWS_BUCKET");
  apply("S3_ACCESS_KEY_ID", "AWS_ACCESS_KEY_ID");
  apply("S3_SECRET_ACCESS_KEY", "AWS_SECRET_ACCESS_KEY");
  apply("S3_KEY_PREFIX", "AWS_S3_PREFIX", "S3_PREFIX");
  return env;
}

export function parseEnv(source = process.env) {
  const normalized = normalizeStorageEnvAliases(source);
  return z
    .object({
      NODE_ENV: z
        .enum(["development", "test", "production"])
        .default("development"),
      PORT: z.coerce.number().int().positive().default(4000),
      API_PREFIX: z.string().default("/api/v1"),
      APP_TIMEZONE: z.string().default("Asia/Kolkata"),
      MONGODB_URI: z
        .string()
        .min(1)
        .default("mongodb://127.0.0.1:27017/swarnagrow?replicaSet=rs0"),
      MONGODB_MAX_POOL_SIZE: z.coerce.number().int().positive().default(50),
      REDIS_URL: z.string().default("redis://127.0.0.1:6379"),
      REDIS_REQUIRED: booleanString,
      RATE_LIMIT_ENABLED: z
        .string()
        .default("true")
        .transform((value) => value === "true"),
      JWT_ACCESS_SECRET: z
        .string()
        .min(32)
        .default(SECRET_DEFAULTS.JWT_ACCESS_SECRET),
      JWT_REFRESH_SECRET: z
        .string()
        .min(32)
        .default(SECRET_DEFAULTS.JWT_REFRESH_SECRET),
      INTEGRATION_ENCRYPTION_KEY: z
        .string()
        .min(32)
        .default(SECRET_DEFAULTS.INTEGRATION_ENCRYPTION_KEY),
      JWT_WEB_TTL: z.string().default("30m"),
      JWT_MOBILE_TTL: z.string().default("60m"),
      REFRESH_TOKEN_DAYS: z.coerce.number().int().positive().default(365),
      CORS_ORIGINS: z
        .string()
        .default(
          "http://localhost:3000,http://localhost:5173,http://localhost:5174",
        ),
      LOG_LEVEL: z.string().default("info"),
      TRUST_PROXY: z.coerce.number().int().min(0).default(1),
      PROVIDER_MODE: z.enum(["mock", "live"]).default("mock"),
      ECOMMERCE_PAYMENTS_ROLLOUT_ENABLED: booleanString,
      /** Customer advance-booking create/renew/pay. Off until the lifecycle is verified end to end. */
      ECOMMERCE_BOOKING_PAYMENTS_ENABLED: booleanString,
      ECOMMERCE_PAYMENT_RECONCILE_GRACE_MS: boundedInt(
        60_000,
        900_000,
        300_000,
      ),
      ECOMMERCE_PAYMENT_RECONCILE_BATCH_SIZE: boundedInt(10, 500, 50),
      ECOMMERCE_PAYMENT_RECONCILE_LEASE_MS: boundedInt(
        30_000,
        600_000,
        120_000,
      ),
      ECOMMERCE_PAYMENT_RECONCILE_MAX_ATTEMPTS: boundedInt(3, 30, 12),
      ECOMMERCE_PAYMENTS_TEST_HARNESS: booleanString,
      PHONEPE_ENV: z.enum(["SANDBOX", "PRODUCTION"]).default("SANDBOX"),
      /** One PhonePe sandbox merchant shared by every jeweller. Optional override of the tenant webhook pair. */
      PHONEPE_SHARED_WEBHOOK_USERNAME: z.string().default(""),
      PHONEPE_SHARED_WEBHOOK_PASSWORD: z.string().default(""),
      PHONEPE_UPI_INTENT_ONLY: booleanString,
      PHONEPE_UPI_APPS: csvString,
      PHONEPE_UPI_FLOWS: upiFlowsString,
      WHATSAPP_BASE_URL: z.string().default(""),
      WHATSAPP_ACCESS_TOKEN: z.string().default(""),
      WHATSAPP_APP_SECRET: z.string().default(""),
      OTP_PROVIDER: z
        .enum(["mock", "msg91", "message_central"])
        .default("mock"),
      /** Allow Play Store review OTP (123456) for go-live jewellers — dev/staging only. */
      PLAYSTORE_REVIEW_OTP_ALLOW_AFTER_GO_LIVE: booleanString,
      OTP_TTL_SECONDS: z.coerce.number().int().positive().default(300),
      OTP_RESEND_COOLDOWN_SECONDS: boundedInt(5, 600, 30),
      OTP_MAX_ATTEMPTS: boundedInt(1, 20, 5),
      /** Exclusive verify lease for Message Central (slow path must not block resend/replace). */
      OTP_MC_VERIFY_LEASE_MS: boundedInt(5_000, 120_000, 45_000),
      /** Exclusive lease while issuing customer/session after OTP validation (AUD-04). */
      OTP_SESSION_ISSUE_LEASE_MS: boundedInt(5_000, 300_000, 120_000),
      /** In-flight lock for concurrent send to same scope (cooldown path + new challenge gate). */
      OTP_SEND_INFLIGHT_LEASE_MS: boundedInt(1_000, 120_000, 30_000),
      /** Sliding window (seconds) for aggregate send budgets (AUD-05). */
      OTP_BUDGET_WINDOW_SECONDS: boundedInt(60, 3_600, 900),
      OTP_BUDGET_MAX_PER_DESTINATION: boundedInt(1, 500, 30),
      OTP_BUDGET_MAX_PER_IP: boundedInt(1, 5_000, 120),
      OTP_BUDGET_MAX_PER_TENANT: boundedInt(1, 5_000, 200),
      OTP_BUDGET_MAX_PER_PROVIDER: boundedInt(1, 50_000, 2_000),
      MESSAGE_CENTRAL_BASE_URL: z
        .string()
        .default("https://cpaas.messagecentral.com"),
      MESSAGE_CENTRAL_TIMEOUT_MS: z.coerce
        .number()
        .int()
        .positive()
        .default(8000),
      /** Pre-tenant merchant signup OTP (VerifyNow platform scope). */
      MESSAGE_CENTRAL_PLATFORM_CUSTOMER_ID: z.string().default(""),
      MESSAGE_CENTRAL_PLATFORM_KEY: z.string().default(""),
      MESSAGE_CENTRAL_PLATFORM_AUTH_TOKEN: z.string().default(""),
      MESSAGE_CENTRAL_PLATFORM_EMAIL: z.string().default(""),
      /** Aliases for ops .env (tenant bootstrap scripts). */
      MESSAGE_CENTRAL_CUSTOMER_ID: z.string().default(""),
      MESSAGE_CENTRAL_AUTH_TOKEN: z.string().default(""),
      MESSAGE_CENTRAL_EMAIL: z.string().default(""),
      MESSAGE_CENTRAL_PLATFORM_COUNTRY_CODE: z.string().default("91"),
      MESSAGE_CENTRAL_PLATFORM_OTP_LENGTH: z.coerce
        .number()
        .int()
        .min(4)
        .max(8)
        .default(6),
      MSG91_AUTH_KEY: z.string().optional(),
      MSG91_OTP_TEMPLATE_ID: z.string().optional(),
      MSG91_SENDER_ID: z.string().optional(),
      MSG91_OTP_VAR: z.string().default("otp"),
      MSG91_DEFAULT_COUNTRY_CODE: z.string().default("91"),
      MSG91_SMS_TIMEOUT_MS: z.coerce.number().int().positive().default(8000),
      S3_REGION: z.string().default("ap-south-1"),
      S3_BUCKET: z.string().default(""),
      S3_ENDPOINT: z.string().default(""),
      S3_KEY_PREFIX: z.string().default(""),
      S3_PUBLIC_BASE_URL: z.string().default(""),
      S3_PUBLIC_OBJECT_URLS: booleanString,
      S3_CATALOG_PUBLIC_READ: booleanString,
      S3_ACCESS_KEY_ID: z.string().default(""),
      S3_SECRET_ACCESS_KEY: z.string().default(""),
      /** Outgoing email (data backups). Unset → backups record "email not configured". */
      SMTP_HOST: z.string().default(""),
      SMTP_PORT: z.coerce.number().int().positive().default(587),
      SMTP_SECURE: booleanString,
      SMTP_USER: z.string().default(""),
      SMTP_PASS: z.string().default(""),
      MAIL_FROM: z.string().default(""),
      MAIL_REPLY_TO: z.string().default(""),
      /** Admin web app origin; backup emails link to <origin>/backup/<code>. */
      BACKUP_PAGE_BASE_URL: z.string().default(""),
      /** Backups built at the same time on the dedicated `backups` worker. */
      DATA_BACKUP_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(4),
      /** Platform panel only: estimated cost of an OTP SMS on the platform account, in paise (0 hides it). */
      OTP_SMS_COST_PAISE: z.coerce.number().int().min(0).max(10_000).default(0),
      FCM_PROJECT_ID: z.string().default(""),
      FCM_SERVICE_ACCOUNT_JSON: z.string().default(""),
      FCM_SHARED_PROJECT_ENABLED: booleanString,
      FCM_SEND_CONCURRENCY: z.coerce.number().int().positive().default(32),
      FCM_MULTICAST_BATCH_SIZE: boundedInt(1, 500, 500),
      FCM_RATE_LIMIT_GLOBAL_PER_SEC: boundedInt(1, 10_000, 200),
      FCM_RATE_LIMIT_GLOBAL_BURST: boundedInt(1, 50_000, 400),
      FCM_RATE_LIMIT_TENANT_PER_SEC: boundedInt(1, 10_000, 80),
      FCM_RATE_LIMIT_TENANT_BURST: boundedInt(1, 50_000, 160),
      FCM_RATE_LIMIT_KEY_TTL_SEC: boundedInt(60, 86_400, 3600),
      FCM_RATE_LIMIT_REDIS_UNAVAILABLE_MS: boundedInt(500, 300_000, 5000),
      FCM_DELIVERY_CLAIM_MS: boundedInt(10_000, 600_000, 120_000),
      FCM_REQUEST_TIMEOUT_MS: boundedInt(1_000, 120_000, 15_000),
      FCM_MAX_ATTEMPTS: boundedInt(1, 10, 3),
      FCM_RETRY_BASE_MS: boundedInt(100, 60_000, 500),
      FCM_MAX_DEVICES_PER_PRINCIPAL: boundedInt(1, 50, 10),
      PHONEPE_REQUEST_TIMEOUT_MS: boundedInt(1_000, 120_000, 20_000),
      PHONEPE_RECONCILE_BATCH_SIZE: boundedInt(1, 500, 50),
      PHONEPE_RECONCILE_STALE_SECONDS: boundedInt(60, 86_400, 900),
      PHONEPE_RECONCILE_MAX_ATTEMPTS: boundedInt(1, 20, 5),
      PHONEPE_RECONCILE_LEASE_MS: boundedInt(10_000, 600_000, 120_000),
      WEBHOOK_MAX_BODY_BYTES: boundedInt(1_024, 10_485_760, 2_097_152),
      WEBHOOK_RATE_LIMIT_WINDOW_MS: boundedInt(1_000, 900_000, 60_000),
      WEBHOOK_RATE_LIMIT_PER_TENANT: boundedInt(10, 50_000, 600),
      WEBHOOK_RATE_LIMIT_PER_IP: boundedInt(10, 100_000, 1200),
      WEBHOOK_PROCESSING_LEASE_MS: boundedInt(30_000, 900_000, 300_000),
      WEBHOOK_SIGNATURE_FAILURE_RETENTION_SEC: boundedInt(
        3_600,
        2_592_000,
        86_400,
      ),
      WEBHOOK_RAW_RETENTION_SEC: boundedInt(3_600, 2_592_000, 604_800),
      WEBHOOK_COMPLETED_RETENTION_SEC: boundedInt(
        86_400,
        31_536_000,
        2_592_000,
      ),
      MESSAGE_DISPATCH_BATCH_SIZE: z.coerce
        .number()
        .int()
        .positive()
        .default(250),
      /** Wake the dispatch drains on inserts (MongoDB change streams); polling remains the fallback. */
      DISPATCH_CHANGE_STREAMS_ENABLED: z
        .string()
        .default("true")
        .transform((value) => value !== "false"),
      DISPATCH_TRIGGER_DEBOUNCE_MS: boundedInt(0, 5_000, 20),
      MESSAGE_DISPATCH_CONCURRENCY: boundedInt(1, 64, 8),
      MESSAGE_DISPATCH_TENANT_BATCH_SIZE: boundedInt(1, 500, 50),
      MESSAGE_DISPATCH_TENANT_PAGE_SIZE: boundedInt(1, 256, 32),
      MESSAGE_DISPATCH_TENANT_QUERY_CONCURRENCY: boundedInt(1, 16, 4),
      SCHEDULER_REQUIRE_WORKER_ROLES: booleanString,
      MESSAGE_DISPATCH_STALE_MS: boundedInt(60_000, 3_600_000, 900_000),
      MESSAGE_DISPATCH_LEASE_MS: boundedInt(5_000, 600_000, 120_000),
      MESSAGE_DISPATCH_DISPATCHED_STALE_MS: boundedInt(
        60_000,
        3_600_000,
        900_000,
      ),
      DISPATCH_RECLAIM_BATCH_SIZE: boundedInt(10, 2000, 200),
      LEGACY_MESSAGE_SEND_OUTBOX_BATCH_SIZE: boundedInt(10, 2000, 200),
      SCHEME_MAINTENANCE_BATCH_SIZE: boundedInt(10, 2000, 200),
      SCHEME_MAINTENANCE_MAX_BATCHES_PER_RUN: boundedInt(1, 500, 50),
      REMINDER_SCHEDULER_MAX_TENANT_BATCHES_PER_RUN: boundedInt(1, 500, 20),
      MESSAGE_WORKER_CONCURRENCY: z.coerce
        .number()
        .int()
        .positive()
        .default(40),
      PUSH_BROADCAST_CHUNK_SIZE: z.coerce
        .number()
        .int()
        .positive()
        .default(400),
      PUSH_BROADCAST_LEASE_MS: boundedInt(10_000, 600_000, 120_000),
      PUSH_BROADCAST_MAX_CHUNK_ATTEMPTS: boundedInt(1, 50, 12),
      FCM_DEFAULT_TTL_SEC: boundedInt(60, 604_800, 86_400),
      REMINDER_SCHEME_BATCH_SIZE: boundedInt(10, 500, 100),
      REMINDER_TENANT_BATCH_SIZE: boundedInt(1, 200, 50),
      REMINDER_SCHEDULER_LEASE_MS: boundedInt(30_000, 900_000, 300_000),
      REMINDER_MAX_SCHEME_BATCHES_PER_TENANT_PER_RUN: boundedInt(1, 500, 5),
      REMINDER_MAX_SCHEMES_PER_TENANT_PER_RUN: boundedInt(10, 50_000, 500),
      PAYMENT_EXPIRY_BATCH_SIZE: boundedInt(10, 1000, 100),
      PAYMENT_EXPIRY_MAX_BATCHES_PER_RUN: boundedInt(1, 500, 20),
      /** Unpaid enrolments stay payable this long after a failed or abandoned first checkout. */
      PENDING_ENROLMENT_EXPIRY_HOURS: boundedInt(1, 8_760, 168),
      MAINTENANCE_CURSOR_TTL_SEC: boundedInt(3_600, 2_592_000, 604_800),
      MAINTENANCE_SCAN_LEASE_MS: boundedInt(5_000, 900_000, 120_000),
      SCHEDULER_JOB_ATTEMPTS: boundedInt(1, 20, 3),
      SCHEDULER_JOB_BACKOFF_MS: boundedInt(1_000, 600_000, 30_000),
      PAYMENTS_JOB_ATTEMPTS: boundedInt(1, 20, 5),
      PAYMENTS_JOB_BACKOFF_MS: boundedInt(1_000, 600_000, 15_000),
      MAINTENANCE_JOB_ATTEMPTS: boundedInt(1, 20, 5),
      MAINTENANCE_JOB_BACKOFF_MS: boundedInt(1_000, 600_000, 15_000),
      WEBHOOK_RECLAIM_BATCH_SIZE: boundedInt(10, 2000, 100),
      WEBHOOK_RECLAIM_MAX_BATCHES_PER_RUN: boundedInt(1, 500, 10),
      /** Optional platform safety cap; 0 = no cap (use tenant plan limit only). */
      PUSH_BROADCAST_MAX_RECIPIENTS: z.coerce.number().int().min(0).default(0),
      REPORT_MAX_SYNC_ROWS: boundedInt(100, 100_000, 5_000),
      REPORT_EXPORT_MAX_ROWS: boundedInt(1_000, 2_000_000, 200_000),
      REPORT_EXPORT_MAX_BYTES: boundedInt(64_000, 524_288_000, 52_428_800),
      REPORT_EXPORT_MAX_RUNTIME_MS: boundedInt(30_000, 3_600_000, 600_000),
      REPORT_EXPORT_MAX_CONCURRENT_PER_TENANT: boundedInt(1, 20, 3),
      REPORT_EXPORT_DOWNLOAD_TTL_MS: boundedInt(60_000, 86_400_000, 900_000),
      REPORT_EXPORT_ARTIFACT_RETENTION_MS: boundedInt(
        86_400_000,
        2_592_000_000,
        604_800_000,
      ),
      READINESS_MESSAGE_QUEUE_LAG_MS: boundedInt(60_000, 3_600_000, 300_000),
      READINESS_WEBHOOK_QUEUE_WAITING_MAX: boundedInt(10, 50_000, 500),
      READINESS_WEBHOOK_EVENT_BACKLOG_MAX: boundedInt(10, 100_000, 1_000),
      READINESS_WEBHOOK_DEAD_LETTER_MAX: boundedInt(0, 10_000, 50),
      MALWARE_SCAN_URL: z.string().url().optional(),
      MALWARE_SCAN_API_KEY: z.string().default(""),
      EXPORT_BASE_URL: z.string().url().default("http://localhost:4000"),
      PUBLIC_BASE_URL: z.string().url().default("http://localhost:4000"),
      SEED_PLATFORM_MOBILE: z.string().default("+919999999999"),
      SEED_PLATFORM_EMAIL: z.string().email().default("ops@platform.com"),
      SEED_PLATFORM_PASSWORD: z.string().min(4).max(128).default("1234"),
      NEBULA_METALS_API_KEY: z.string().default(""),
      NEBULA_METALS_BASE_URL: z.string().url().default("https://workspace.nebulaapi.com"),
      GEMINI_API_KEY: z.string().default(""),
      ASSISTANT_MODEL: z.string().default("gemini-3.5-flash-lite"),
      ASSISTANT_LLM_TIMEOUT_MS: boundedInt(3_000, 120_000, 20_000),
      ASSISTANT_ENABLED: booleanString,
      /** "agent" = tool-calling Sidekick (default); "router" = legacy single-shot interpreter. */
      ASSISTANT_ENGINE: z.enum(["agent", "router"]).default("agent"),
      /** Max model rounds per question (tool rounds + final answer). */
      ASSISTANT_MAX_STEPS: boundedInt(2, 8, 5),
      /** Questions per tenant per IST day; 0 = unlimited. */
      ASSISTANT_DAILY_QUESTION_LIMIT: boundedInt(0, 100_000, 300),
      /** Optional sampling temperature override (blank = model default; 2.x models use 0.2). */
      ASSISTANT_TEMPERATURE: z.string().default(""),
      // "minimal" | "low" | "medium" | "high" | "off" (model default). Empty = fastest level per model.
      ASSISTANT_THINKING_LEVEL: z.string().default(""),
      /** Optional USD per 1M tokens overrides for cost tracking (blank = built-in table). */
      ASSISTANT_PRICE_INPUT_PER_M: z.string().default(""),
      ASSISTANT_PRICE_OUTPUT_PER_M: z.string().default(""),
      ASSISTANT_PRICE_CACHED_PER_M: z.string().default(""),

      // --- Demo Builder (platform prospect demos) ---
      /** Master switch for the Platform Manager Demo Builder APIs/UI. */
      DEMO_BUILDER_ENABLED: booleanString,
      /** Public /demo/:publicId entry + session-exchange routes. Can be enabled independently so a demo can be built and reviewed before it is shareable. */
      DEMO_PUBLIC_ENTRY_ENABLED: booleanString,
      /** Allows the tenant-demo payment/side-effect adapter to simulate outcomes for isDemo tenants, including in production. Never enables global mock mode. */
      TENANT_DEMO_SIMULATION_ENABLED: booleanString,
      DEMO_DEFAULT_EXPIRY_DAYS: boundedInt(1, 365, 14),
      DEMO_MAX_EXPIRY_DAYS: boundedInt(1, 365, 60),
      /** Days an expired/disabled demo generation is retained before DemoCleanup purges it. */
      DEMO_PURGE_RETENTION_DAYS: boundedInt(1, 90, 7),
      /** Platform-wide ceiling on concurrently READY demo instances; provisioning is refused above this. */
      DEMO_MAX_ACTIVE_INSTANCES: boundedInt(1, 10_000, 200),
      /** Source tenant code for auto-provisioned landing demo requests (default KAIRALI). */
      LANDING_DEMO_TEMPLATE_TENANT_CODE: z.string().default("KAIRALI"),
      LANDING_DEMO_AUTO_PROVISION: z
        .string()
        .default("true")
        .transform((value) => value === "true"),
    })
    .superRefine((_value, context) => {
      const nodeEnv = normalized.NODE_ENV ?? "development";
      if (nodeEnv !== "production") return;
      const offending = [];
      for (const key of REQUIRED_PRODUCTION_SECRETS) {
        const raw = normalized[key];
        if (
          raw == null ||
          String(raw).trim() === "" ||
          raw === SECRET_DEFAULTS[key]
        )
          offending.push(key);
      }
      const redisRequired = normalized.REDIS_REQUIRED ?? "false";
      if (redisRequired !== "true") offending.push("REDIS_REQUIRED");
      const rateLimitEnabled = normalized.RATE_LIMIT_ENABLED ?? "true";
      if (rateLimitEnabled !== "true") offending.push("RATE_LIMIT_ENABLED");
      const providerMode = normalized.PROVIDER_MODE ?? "mock";
      if (providerMode !== "live") offending.push("PROVIDER_MODE");
      const otpProvider = normalized.OTP_PROVIDER ?? "mock";
      if (otpProvider === "mock") offending.push("OTP_PROVIDER");
      if (normalized.PLAYSTORE_REVIEW_OTP_ALLOW_AFTER_GO_LIVE === true) {
        offending.push("PLAYSTORE_REVIEW_OTP_ALLOW_AFTER_GO_LIVE");
      }
      if (otpProvider === "msg91") {
        for (const key of [
          "MSG91_AUTH_KEY",
          "MSG91_OTP_TEMPLATE_ID",
          "MSG91_SENDER_ID",
        ]) {
          const raw = normalized[key];
          if (raw == null || String(raw).trim() === "") offending.push(key);
        }
      }
      if (otpProvider === "message_central") {
        /* Per-tenant Message Central credentials; no platform-wide MSG91 keys required. */
      }
      const phonePeEnv = normalized.PHONEPE_ENV ?? "SANDBOX";
      if (phonePeEnv !== "PRODUCTION") offending.push("PHONEPE_ENV");
      const sharedFcm = normalized.FCM_SHARED_PROJECT_ENABLED ?? "false";
      if (sharedFcm === "true" && !fcmEnvConfigured(normalized)) {
        offending.push("FCM_PROJECT_ID", "FCM_SERVICE_ACCOUNT_JSON");
      }
      for (const key of [
        "S3_BUCKET",
        "S3_ACCESS_KEY_ID",
        "S3_SECRET_ACCESS_KEY",
      ]) {
        const raw = normalized[key];
        if (raw == null || String(raw).trim() === "") offending.push(key);
      }
      const corsOrigins =
        normalized.CORS_ORIGINS ??
        "http://localhost:3000,http://localhost:5173,http://localhost:5174";
      if (
        corsOrigins ===
        "http://localhost:3000,http://localhost:5173,http://localhost:5174"
      )
        offending.push("CORS_ORIGINS");
      for (const key of ["PUBLIC_BASE_URL", "EXPORT_BASE_URL"]) {
        const raw = normalized[key];
        try {
          const url = new URL(raw);
          if (
            url.protocol !== "https:" ||
            ["localhost", "127.0.0.1", "0.0.0.0"].includes(url.hostname)
          )
            offending.push(key);
        } catch {
          offending.push(key);
        }
      }
      if (offending.length) {
        context.addIssue({
          code: "custom",
          message: `Production environment misconfiguration: ${offending.join(", ")}`,
          path: offending,
        });
      }
    })
    .safeParse(normalized);
}

const parsed = parseEnv(process.env);
if (!parsed.success) {
  console.error(
    "Invalid environment configuration",
    parsed.error.flatten().fieldErrors,
    parsed.error.issues.map((issue) => issue.message),
  );
  process.exit(1);
}

export const env = Object.freeze({
  ...parsed.data,
  corsOrigins: parsed.data.CORS_ORIGINS.split(",")
    .map((value) => value.trim())
    .filter(Boolean),
});
