# SwarnaGrow Backend — Developer Onboarding Guide

This guide is for a backend developer joining SwarnaGrow. After reading it you should be able to run the system locally, find the code for any feature, understand the money rules that must never break, fix bugs safely, and add new features in the house style.

It was written from the code on branch `remediation/phase-1-isolation` (December 2026). When this guide and the code disagree, **the code wins**. Several older documents in `docs/` lag behind the code; known mismatches are called out in section 15.

---

## Table of contents

1. [What SwarnaGrow is](#1-what-swarnagrow-is)
2. [Glossary of business terms](#2-glossary-of-business-terms)
3. [Tech stack and repository layout](#3-tech-stack-and-repository-layout)
4. [Running locally](#4-running-locally)
5. [Architecture: how a request flows](#5-architecture-how-a-request-flows)
6. [Golden rules (money, ledgers, transactions)](#6-golden-rules-money-ledgers-transactions)
7. [Module: Identity, auth, tenants, platform, demo](#7-module-identity-auth-tenants-platform-demo)
8. [Module: Gold savings schemes, customers, cash, redemption](#8-module-gold-savings-schemes-customers-cash-redemption)
9. [Module: Payments, PhonePe, webhooks, refunds, settlement](#9-module-payments-phonepe-webhooks-refunds-settlement)
10. [Module: Ecommerce (jewellery shop)](#10-module-ecommerce-jewellery-shop)
11. [Module: Digital metals (Digi Gold / Silver)](#11-module-digital-metals-digi-gold--silver)
12. [Smaller modules](#12-smaller-modules)
13. [Background work: queues, workers, schedulers, outbox](#13-background-work-queues-workers-schedulers-outbox)
14. [Testing, quality gates, scripts, deployment](#14-testing-quality-gates-scripts-deployment)
15. [Known doc-vs-code mismatches and sharp edges](#15-known-doc-vs-code-mismatches-and-sharp-edges)
16. [Playbook: fixing a bug](#16-playbook-fixing-a-bug)
17. [Playbook: adding a feature](#17-playbook-adding-a-feature)
18. [Where to read next](#18-where-to-read-next)

---

## 1. What SwarnaGrow is

SwarnaGrow is a **multi-tenant SaaS for Indian jewellers**. Each jeweller (a "tenant") gets:

- A **tenant admin portal** (web) for owners, admins, and branch managers.
- A **staff / collection-agent app** (Flutter) for counter staff and field agents who collect cash.
- A **white-labelled customer app** (Flutter) where the jeweller's customers join savings schemes, pay online, shop for jewellery, and buy digital gold.

SwarnaGrow itself operates a **Platform Manager** (super-admin console) to onboard jewellers, manage subscriptions, configure payment credentials, and run demos.

The product modules, roughly in order of importance:

| Module | What it does for the jeweller |
|---|---|
| **Gold savings schemes** | Customers pay monthly (or daily/weekly) instalments; at maturity they redeem for gold/jewellery, often with a bonus. The core of the business. |
| **Payments** | Cash/UPI/card at the counter, plus online payments through PhonePe. |
| **Ecommerce** | A jewellery shop inside the customer app: catalogue, gold-rate pricing, orders, delivery/pickup, COD, returns, advance bookings, and paying with a matured scheme. |
| **Digital metals** | Customers buy, sell back, and physically redeem digital gold/silver held by the jeweller. |
| **Gold leasing** | Customers lock part of their digital gold for a term and earn a monthly gold bonus. |
| **Supporting modules** | Auto gold rates from the AKGSMA board, reports/exports, AI assistant ("Sidekick"), data-backup emails, staff notifications, grievances, uploads, legal pages, branding. |

Related repositories:

- `SwarnaGrow-Tenant-Admin` — Next.js + Redux Toolkit + shadcn portal. Despite its name it hosts several portals: tenant admin, platform, customer web, and agent (`src/app/*-router.tsx`, `src/features/*`). Its API clients live in `src/store/api/`.
- Flutter customer and staff apps (separate repos). Their integration contracts live in this repo as `docs/FLUTTER_*.md`.

---

## 2. Glossary of business terms

| Term | Meaning |
|---|---|
| **Tenant** | One jeweller business. Has a unique `code` (e.g. `KAIRALI`, `AIRA`, `EVOLUXE`) that customer apps use to identify the shop. |
| **Branch** | A showroom of a tenant. The head office is usually code `MAIN`. |
| **Scheme plan** | A product template ("11-month gold plan, ₹5,000/month, 1 free instalment"). Model `SchemePlan`. |
| **Scheme / enrolment** | One customer's membership of a plan. Model `Scheme`. Freezes a `planSnapshot` at join time. |
| **Fixed scheme** | Pay a set amount on a schedule (`installments[]`). Missed payments become overdue and can default. |
| **Flexible scheme** | Pay any amount within limits. Has a free window, then a "capped" phase with monthly maximums. Capped allowances are optional and never create dues. |
| **Collection scheme** | Daily/weekly/monthly collection plans (Aira-style), configured through `collectionRules`. |
| **One-time gold** | A single upfront gold purchase that earns a gold bonus over the term (`oneTimeRules`). |
| **Maturity** | The contractual end date when the customer can redeem. Paying early does not mature a fixed scheme early. |
| **Redemption** | Settling a matured (or prematurely closed) scheme: cash, gold handover, or purchase adjustment. |
| **22K rate** | Price per gram of 22-carat gold. Scheme weight plans convert rupees to grams at this rate. |
| **AKGSMA board** | The All Kerala Gold & Silver Merchants Association's published daily rates. Scraped for auto-rates. |
| **Paise** | 1/100 of a rupee. **All money is stored as integer paise.** |
| **mg / µg** | Milligrams (schemes) and micrograms (digital metals, gold leasing). All weights are integers. |
| **IST** | India Standard Time (`Asia/Kolkata`). Business days and cron schedules use IST. |
| **KYC** | Aadhaar/PAN verification of a customer. Can be mandatory for enrolment and redemption. |
| **Collection agent** | Field staff who collect cash at customers' homes and later hand it over to the branch. |
| **Cash handover** | An agent transferring collected cash to the branch, which accepts, rejects, or flags a discrepancy. |
| **COD** | Cash on delivery (ecommerce). |
| **GST / place of supply** | Indian tax; intra-state vs inter-state determines which tax lines apply. |
| **PhonePe** | The payment gateway. Each jeweller (and optionally each branch) has its own PhonePe merchant credentials. |
| **Hedge book** | The jeweller's view of their net digital-metal obligation to customers per day. |

---

## 3. Tech stack and repository layout

**Stack**

- Node.js 22+, ECMAScript modules (`"type": "module"`), **plain JavaScript** (no TypeScript), Express 5.
- MongoDB via Mongoose 8. **Must be a replica set**, because financial writes use multi-document transactions.
- Redis + BullMQ for queues, rate limits, OTP storage, staff-notification pub/sub.
- Zod for request and environment validation. Argon2id passwords. JWT access tokens plus rotating refresh tokens.
- Pino logs, Helmet, CORS allow-list, trace IDs, idempotency keys.
- Integrations: PhonePe (`@phonepe-pg/pg-sdk-node`), Firebase Cloud Messaging, AWS S3, MSG91 / Message Central (SMS OTP), SMTP (Nodemailer), Gemini (AI assistant). WhatsApp sending has been **removed**.
- Socket.IO for realtime customer events and staff alerts.
- `decimal.js` for rate math; `pdfkit` and `exceljs` for documents.

**Layout**

```text
api/                Vercel serverless entry (index.js) and cron handlers (cron/queue-tick.js, cron/keep-warm.js)
src/
  server.js         Long-lived API process: DB, Redis, outbox dispatcher, HTTP, Socket.IO
  app.js            Express app: middleware order, health checks, routers
  config/           env.js (Zod-validated env), database.js, redis.js, logger.js
  constants/        enums.js (all status enums), permissions.js (roles → permissions), plan-features.js, platform-feature-flags.js
  routes/           One router per consumer/domain; index.js mounts them
  controllers/      Thin HTTP adapters: parse req → call service → sendSuccess/sendList
  services/         Business rules and transaction boundaries (the real logic)
  lib/              ~380 focused helpers: money, pricing, state transitions, policies, PDFs, PhonePe helpers…
  models/           Mongoose schemas and indexes; index.js re-exports all models
  validators/       Zod request schemas
  middlewares/      auth, tenant scope, validation, idempotency, rate limits, errors, module gates
  integrations/     External providers (PhonePe, FCM, S3, OTP, mail, LLM), each with mock mode
  queues/           BullMQ queue factory, transactional-outbox dispatcher, change-stream triggers
  workers/          Job processors (index.js wires queues → processors.js)
  schedulers/       Repeatable job registration (repeatable-jobs.js is the source of truth)
  realtime/         Socket.IO: customer-socket.js, staff-socket.js
tests/              ~400 node:test files using an in-memory Mongo replica set
scripts/            Seeds per jeweller, patches, migrations, audits, imports, ops tools
docs/               Contracts, module specs, runbooks, Flutter integration guides
```

**Size orientation.** About 255k lines of JS. The largest files are where most bugs live: `services/payment.service.js` (~2.8k lines), `services/scheme.service.js` (~2.5k), `services/redemption.service.js` (~1.9k), `services/tenant.service.js`, `services/platform.service.js`, `services/gold-lease.service.js`, `workers/processors.js`.

---

## 4. Running locally

### Prerequisites

- Node 22+.
- MongoDB **as a replica set**: for example `mongodb://127.0.0.1:27017/swarnagrow?replicaSet=rs0`, or an Atlas dev cluster. A standalone `mongod` will fail on the first transaction.
- Redis (recommended). Without Redis the API still serves requests, but queued work (pushes, exports, webhooks, reconcile) stays pending.

### First run

```bash
npm install
cp .env.example .env          # then fill in MONGODB_URI, REDIS_URL, PORT
npm run seed                  # platform user + baseline data
npm run seed:demo             # optional: rich demo tenant
npm run dev                   # API (watch mode) + BullMQ worker in one terminal
```

- API base: `http://localhost:<PORT>/api/v1` (default port 4000; some handoff `.env` files use 4050).
- Liveness: `GET /health`. Readiness: `GET /health/ready` (in production this also checks workers and queues).
- Demo logins: `docs/QA_DEMO_CREDENTIALS.md` in this repo and `docs/DEMO_CREDENTIALS.md` in the admin repo.

### Process split (production-like)

```bash
npm run dev:api      # HTTP API only, watch mode
npm run worker       # BullMQ consumers
npm run scheduler    # registers repeatable jobs, then exits
```

### Provider mode

`PROVIDER_MODE=mock` (the default) makes OTP, PhonePe, S3, push, and mail deterministic without vendor credentials. Mock OTP and mock storage (`/mock-storage/*`, files under `.mock-storage/`) are for development only. Production **refuses to boot** with mock providers (see section 14).

### Secrets hygiene

The repo working tree contains real-looking credential files (`.env`, `.env.production.local`, `swarna-grow-firebase-adminsdk-*.json`, `google-services.json`). Treat them as sensitive: never paste them into tickets or chats, and don't commit new secrets. Tenant integration secrets (PhonePe, FCM, Message Central) are stored in MongoDB encrypted with AES-256-GCM using `INTEGRATION_ENCRYPTION_KEY` (`src/lib/crypto.js`). That key must stay identical across the API and workers.

---

## 5. Architecture: how a request flows

### Processes

| Process | Entry | Runs |
|---|---|---|
| API (long-lived) | `src/server.js` | Express, outbox dispatcher (polls every 2s, plus Mongo change-stream wake-ups), Socket.IO |
| API (Vercel) | `api/index.js` | Express only. **No dispatcher, no sockets, no workers.** |
| Worker | `src/workers/index.js` | BullMQ consumers for all queues (deployed on Render) |
| Scheduler | `src/schedulers/index.js` | Registers repeatable jobs and exits |
| Vercel cron | `api/cron/queue-tick.js` | Runs one dispatch cycle and lease reclaims inline; requires `CRON_SECRET` |

### Middleware order (`src/app.js`)

1. `Cache-Control: no-store`, trace ID (`X-Trace-Id`), pino-http, Helmet, CORS (open only for `/api/v1/public/aira`), compression.
2. `/health`, `/health/ready`.
3. `/api/v1/webhooks/*` gets a **raw** body (needed for signature checks). This is mounted *before* `express.json`.
4. Raw-body routes for upload content PUTs and mock storage.
5. `express.json` (1 MB limit).
6. `apiRouter` from `src/routes/index.js`.
7. 404 handler, then the error handler.

### Router mounting (`src/routes/index.js`)

| Prefix | Guard | Router file(s) |
|---|---|---|
| `/public` | none (rate-limited) | `public.routes.js` |
| `/auth` | per-route | `auth.routes.js` |
| `/platform` | `PLATFORM_USER` (after login routes) | `platform.routes.js` |
| `/app/auth` | per-route | `app-auth.routes.js` |
| `/admin/customers` | `TENANT_USER` + `tenantScope` | `admin-customers.routes.js` |
| `/admin` | `TENANT_USER` + `tenantScope` | `admin-config`, `admin-schemes`, `admin-operations`, `admin-analytics`, `admin-ecommerce`, `admin-digital-metals`, `admin-gold-lease`, `admin-aira` |
| `/admin/assistant` | `TENANT_USER` + `tenantScope` | `assistant.routes.js` |
| `/staff` | `TENANT_USER` + `tenantScope` + capability `staffAppEnabled` + agent capabilities | `staff.routes.js` |
| `/app` | `CUSTOMER` + `tenantScope` + capability `customerAppEnabled` | `app.routes.js` |
| `/webhooks` | signature only | `webhook.routes.js` |

### Typical route → controller → service

```js
router.post(
  "/schemes/:schemeId/payment-intents",
  validate({ params, body }),   // Zod, src/middlewares/validation.middleware.js
  idempotent,                   // X-Idempotency-Key, src/middlewares/idempotency.middleware.js
  asyncHandler(controller.createIntent),
);
```

Controllers stay thin. Business logic and transactions live in `src/services/`; reusable pure logic lives in `src/lib/`. Admin and staff routes attach permissions with `requirePermission(...)` or the `guarded` / `guardedAny` helpers in `src/lib/route.js`.

### Response envelopes

Success (`src/lib/response.js`):

```json
{ "success": true, "data": { }, "meta": { } }
```

Error (`src/lib/app-error.js` + `src/middlewares/error.middleware.js`):

```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "Please correct the highlighted fields.",
    "details": [{ "field": "body.mobile", "message": "..." }],
    "traceId": "..."
  }
}
```

Throw errors through the `errors` factory: `validation` (400), `unauthenticated` (401), `forbidden` (403), `notFound` (404), `conflict` (409), `business` (422), `dependency` (503). Unknown errors become `INTERNAL_ERROR` (500) and may be stored in `ErrorLog`, which the platform can view at `GET /platform/error-logs`.

### IDs and pagination

- `createId(kind)` in `src/lib/ids.js` produces `prefix_ULID` (`tnt_…`, `cus_…`, `sch_…`, `pay_…`). Some models use `stringId(prefix)` from `schema-helpers.js`, which prefixes a Mongo ObjectId instead. Both formats exist; treat IDs as opaque strings.
- Lists use cursor pagination (`src/lib/pagination.js`, `src/lib/cursor.js`). Cursors are bound to the sort and filter; changing filters with an old cursor returns `CURSOR_FILTER_MISMATCH`.

---

## 6. Golden rules (money, ledgers, transactions)

Breaking any of these causes financial bugs. Code review should check them on every change.

1. **Integers only.** Money is integer **paise**; scheme weight is integer **mg**; digital-metal and lease weight is integer **µg** (`1 g = 1,000,000 µg`). Never store floats. Use `src/lib/money.js` helpers and `decimal.js` for intermediate math, with explicit rounding.
2. **Ledgers are append-only.** `LedgerEntry` (schemes), `DigitalMetalJournal`, `CashAdjustment`, `AuditEvent`, `DemoEvent`, and gold-rate rows use `immutablePlugin`, which blocks updates and deletes. To fix a mistake, post a `REVERSAL` or adjustment entry.
3. **Financial writes go inside a transaction.** Use `withTransaction` from `src/lib/transaction.js` (snapshot read concern, majority write concern).
4. **No external network calls inside a transaction.** PhonePe initiation, refunds, status checks, SMS, and pushes happen **outside** the callback. Reserve or claim state inside the transaction, call the provider after commit, then record the outcome.
5. **Outbox events share the transaction session.** Any `enqueueEcommerce…`, `enqueueDigitalMetal…`, or flex-policy outbox call must pass `session`. `scripts/audit-outbox-transaction-session.js` (part of `npm run check`) fails the build otherwise.
6. **Money-moving endpoints are idempotent.** Require `X-Idempotency-Key` via the `idempotent` middleware, or a domain-level idempotency key stored on the record.
7. **Online payment truth flow.** Gateway initiation creates one `PENDING` `Payment` (or attempt). Only a verified success (webhook, reconcile, or poll) converts that **same** record to success and posts the ledger entry. Finalization must be idempotent, keyed by the provider transaction ID.
8. **Use stored gateway credentials.** Once a payment is stamped with a `gatewayAccountKey` (`MAIN` or a branch account), status checks and refunds must use that key's credentials. Never fall back to another merchant.
9. **Tenant isolation.** Every query must be scoped by `tenantId` from `req.scope`, and by `branchId` for branch-scoped roles. Never trust a tenant or branch ID from the request body.
10. **Client totals are never trusted.** Prices, taxes, and amounts are recomputed server-side from snapshots and current rates.
11. **Locked business decisions** in `docs/LOCKED_BUSINESS_DECISIONS.md` override older contract examples (see section 8).

---

## 7. Module: Identity, auth, tenants, platform, demo

### Concepts

| Subject type | Who | Login |
|---|---|---|
| `PLATFORM_USER` (role `SUPER_ADMIN`) | SwarnaGrow operators | Email + password at `POST /platform/auth/login` |
| `TENANT_USER` | Jeweller staff | Mobile + password at `POST /auth/login` |
| `CUSTOMER` | Shop customers | OTP (default) or password at `/public/auth/*`; refresh at `/app/auth/refresh` |

Tenant roles (`src/constants/permissions.js`):

| Role | Scope | Permissions |
|---|---|---|
| `TENANT_OWNER` | TENANT | `*` (everything) |
| `TENANT_ADMIN` | TENANT | All except owner-only grants (currently `ecommerce.booking.fee.waive`) |
| `BRANCH_MANAGER` | BRANCH | Explicit list |
| `BRANCH_STAFF` | BRANCH | Explicit list |
| `COLLECTION_AGENT` | BRANCH | Base list plus tenant-enabled capabilities |

- **Effective permissions** = `ROLE_PERMISSIONS[role]` ∪ `user.permissions` ∪ `user.permissionOverrides`, baked into the JWT `per` claim at login.
- **Collection agents** are special. `authenticate` replaces their JWT permissions with the base agent list. Only on `/staff` does `applyAgentCapabilities` add `customer.write` / `customer.kyc` (if `operations.agentCanRegisterCustomers`) and `plan.read` / `scheme.write` (if `operations.agentCanEnrolSchemes`).
- **Branch scope.** `tenantScope` sets `req.scope = { tenantId, branchId? }`. Branch roles must have a branch. Tenant-scoped roles may narrow with `?branchId=`. Only `TENANT_OWNER` may send `x-acting-branch-id` to act as a branch.
- **Platform users have no permission matrix.** Any `PLATFORM_USER` can call any platform route.

### Auth flows

- **Staff login** (`src/services/auth.service.js`): find the user by mobile. If the mobile exists in several tenants, the API returns `409 TENANT_SELECTION_REQUIRED` unless `tenantCode` is sent. Verify the Argon2id hash, check `staffAppEnabled` for mobile clients, then `issueSession`.
- **Sessions and tokens** (`src/services/token.service.js`): each login creates a `Session` row. The access JWT carries `typ, tid, bid, rol, per, did, sv, sid`. Web access TTL is 30 minutes, mobile 60 minutes; refresh tokens last 365 days.
- **Refresh rotation**: each refresh consumes the session and creates a successor in the same `familyId`. Reusing a consumed refresh token after a 30-second grace period revokes the **whole family** (`TOKEN_REUSE_DETECTED`).
- **`authenticate`** (`src/middlewares/auth.middleware.js`) checks, in order: a live non-revoked `Session` (`sid`); an active user/customer; `securityVersion` equal to the JWT `sv`; an active tenant (`ACTIVE` or `PENDING_SETUP`); an active subscription (demo tenants are exempt); and demo-session validity.
- **`securityVersion`** is bumped on password change/reset to invalidate every outstanding access token immediately.
- **Customer OTP** (`src/integrations/otp.provider.js`, `src/lib/otp-redis-store.js`):
  - The request endpoint is rate-limited to 5 per 15 minutes per IP+mobile.
  - Delivery order: tenant Message Central credentials, then platform Message Central (merchant signup only), then MSG91 or mock.
  - Challenges live in Redis (required in production) and have budgets per destination, IP, tenant, and provider.
  - A `LOGIN` request for an unregistered mobile flips to `SIGNUP` when self-registration is enabled. Verify then creates the customer (`ensureCustomerAfterOtp`).
  - Usage is recorded in `OtpEvent` / `OtpDailyUsage` and reported to the jeweller and the platform.
- **Play Store review OTP**: a fixed `123456`, only while `operations.playStoreReviewOtpEnabled` is on and before go-live (`src/lib/playstore-review-otp.js`). Go-live clears the flag.
- **Staff forgot-password** always returns `{ accepted: true }` (no user enumeration), sends a `PASSWORD_RESET` OTP, which yields a 30-minute reset token.
- **Merchant self-signup** (`src/services/signup.service.js`): start, verify OTP, then receive a signup token. Next come plan selection, payment initiation, and status polling. On success the API provisions the Tenant, a `MAIN` branch, and an owner with `mustSetPassword`.

### Tenant lifecycle and platform features

- `TenantStatus`: `PENDING_SETUP` → `ACTIVE` (go-live) → `SUSPENDED` / `CANCELLED`. Go-live requires verified PhonePe credentials and at least one active branch. In production, boot fails if a live tenant still has **sandbox** PhonePe credentials (`src/lib/production-boot-checks.js`).
- **Subscriptions**: catalogue in `SubscriptionPlan`; per-tenant limits, features, and overrides under `tenant.subscription`. Default features are in `src/constants/plan-features.js`; resolution happens in `src/lib/feature-entitlements.js` and `src/lib/tenant-limits.js`.
- **Feature flags** (`src/constants/platform-feature-flags.js`): `customerSelfEnrol`, `flexibleScheme`, `passbookImageOnPayment`, `onlinePayments`, `staffAppEnabled`, `customerAppEnabled`.
- **Product modules** are toggled from the platform: ecommerce, digital metals (including pause, tax-profile approval, and terms publishing), gold lease, and custom branding.
- **Integrations** (encrypted): PhonePe MAIN plus per-branch accounts (`src/services/platform-branch-gateway.service.js`; active payment accounts are paused or retired, never deleted), FCM service account, and Message Central.
- **Legal pages** (`src/services/legal-pages.service.js`), **custom branding** (`src/services/custom-branding.service.js`), **subscription invoices** (`src/services/subscription-invoice-pdf.service.js`), **audit** (`src/services/audit.service.js`, `src/lib/platform-audit.js`), and **sequences** (`src/services/sequence.service.js` with the `Counter` model).

### Demo builder

Used to show prospects a fully working jeweller shop.

- **Templates**: a source tenant is snapshotted into versioned chunks (`src/services/demo-template.service.js`).
- **Instances**: a template version is cloned into a new `Tenant` with `isDemo: true` (`src/services/demo-provision.service.js`, `src/services/demo-instance.service.js`). `src/lib/demo-clone-registry.js` decides per model whether data is `COPY`, `REBUILD`, `SYNTHETIC`, or `EXCLUDE`. **Add every new model to this registry** (`scripts/check-demo-clone-registry-coverage.mjs` verifies it).
- **Sessions**: `POST /public/demo/:publicId/session` exchanges the link secret for a customer session with demo claims. `src/lib/demo-session-guard.js` rejects sessions when the instance is disabled, expired, regenerated, or its link was rotated. Normal OTP sessions can never target a demo tenant.
- **Landing-page requests** can auto-provision a demo (`src/services/landing-demo-*.service.js`).
- Environment switches: `DEMO_BUILDER_ENABLED`, `DEMO_PUBLIC_ENTRY_ENABLED`, `TENANT_DEMO_SIMULATION_ENABLED`.

### Key routes

| Area | Routes |
|---|---|
| Staff auth | `POST /auth/login`, `/auth/refresh`, `/auth/forgot-password`, `/auth/set-password`, `/auth/change-password`, `/auth/logout(-all)`; `GET /auth/me`, `/auth/devices` |
| Customer auth | `POST /public/auth/otp/request`, `/public/auth/otp/verify`, `/public/auth/login-password`; `POST /app/auth/refresh`, `/app/auth/logout`; `GET /app/auth/me` |
| Public | `GET /public/tenants/resolve`, `/public/tenants/:id/branches`, `/public/app-config`, `/public/legal/:tenantCode/:kind`; signup under `/public/signup/*`; public pay links under `/public/pay/:linkToken*` |
| Admin config (`admin-config.routes.js`) | `/admin/settings/{profile,branding,operations,data-backup,otp-usage}`, `/admin/branches*`, `/admin/staff*`, `/admin/gold-rate*`, `/admin/subscription*`, `/admin/alerts*`, `/admin/notifications*`, `/admin/uploads*` |
| Platform (`platform.routes.js`) | `/platform/tenants*` (create, go-live, suspend, reactivate, integrations, subscription, flags, product modules, legal pages, custom branding, invoices), `/platform/subscription-plans*`, `/platform/demo/*`, `/platform/landing-demo-requests*`, `/platform/dashboard/*`, `/platform/audit-logs`, `/platform/webhook-failures*`, `/platform/error-logs`, `/platform/reports/*` |

### Models

`src/models/identity.models.js`: `Tenant` (unique `code`, owner `mobile`, `operations`, `subscription`, `featureFlags`, `integrationSecrets` with `select: false`), `Branch` (unique `tenantId + code`), `User` (unique `tenantId + mobile + type`), `Session` (TTL on `expiresAt`), `Signup`, `PasswordResetToken`. Also `platform.models.js`, `demo.models.js`, `governance.models.js` (`AuditEvent`, `WebhookEvent`, `IdempotencyRecord`, `ErrorLog`), `otp-usage.models.js`, and `customer.model.js`.

### Gotchas

- Agent capability permissions apply only on `/staff`, not on `/admin`.
- The `Session` schema comments say demo fields are "not yet enforced"; they **are** enforced now.
- Three different "handover codes" exist: cash handover (agent → branch), the staff handover challenge (ecommerce/digital-metals pickup, `src/lib/staff-handover-challenge.js`), and the redemption handover OTP. Don't mix them up.
- The `Tenant.mobile` unique index has a legacy unconditional version and a partial live-only version. Demo tenants without a mobile can collide until the index rollout completes (`docs/demo-builder-phase-1-2-foundation.md`).

**Tests:** `auth-security`, `security-version`, `authorization`, `otp-*`, `msg91-otp-delivery`, `message-central-otp`, `playstore-review-otp`, `platform-*`, `custom-branding`, `legal-pages`, `phase4-cron-auth`.
**Docs:** `API_CONTRACT_SUPER_ADMIN.md`, `API_CONTRACT_ADMIN.md`, `API_CONTRACT_STAFF.md`, `API_CONTRACT_CUSTOMER.md`, `otp-and-online-payment-tracking.md`, `demo-builder-phase-1-2-foundation.md`, `branch-phonepe-accounts.md`, `custom-branding.md`.

---

## 8. Module: Gold savings schemes, customers, cash, redemption

This is the heart of the product. Most code lives in `src/services/{plan,scheme,payment,redemption,cash,customer,customer-app,scheme-maintenance}.service.js` and many `src/lib/*` helpers.

### Plans vs schemes

- **`SchemePlan`** (`src/models/scheme.models.js`) is the template. Status goes `DRAFT` → `ACTIVE` → `INACTIVE`. Once set, core rule groups are immutable on update (value basis, payment pattern, duration, instalments, collection/one-time/purchase rules, benefit, redemption rules). See `plan.service.js`.
- **`Scheme`** is the enrolment. It copies the full `planSnapshot` at enrol time, so later plan edits never change existing contracts. **Always read rules from the scheme snapshot, not the live plan.**

### Plan configuration axes (`src/constants/enums.js`, `src/validators/common.validators.js`)

| Axis | Values |
|---|---|
| `ValueBasis` | `CASH`, `GOLD_WEIGHT` (each payment converts paise to mg at the day's 22K rate) |
| `PaymentPattern` | `FIXED` (`installments[]`), `FLEXIBLE` (`cycles[]` plus `flexiblePhase`: `FLEXIBLE` → `CAPPED`) |
| `AmountMode` | `JEWELLER_FIXED`, `JEWELLER_SLABS`, `CUSTOMER_CHOSEN` |
| `FirstInstallmentMode` | `COLLECT_NOW`, `START_NEXT_CYCLE` |
| `DueDateRule` | `FIXED_DAY_OF_MONTH`, `JOIN_ANNIVERSARY` |
| `PhaseMode` | `SINGLE`, `FLEXIBLE_THEN_CAPPED` |
| `CapMode` | `NONE`, `FLEXIBLE_PHASE_AVERAGE` (caps round up) |
| `CarryForwardMode` | `NONE` only. Unused allowance never carries forward. |
| `collectionRules` | frequency `DAILY` / `WEEKLY` / `MONTHLY`; amount `PER_COLLECTION` / `TOTAL_TARGET`; maturity `ENROLMENT_ANNIVERSARY` / `FIRST_PAYMENT_ANNIVERSARY` / `CALENDAR_MONTH_END` (`src/lib/collection-schedule.js`) |
| `oneTimeRules` | one upfront gold payment; bonus timing `MONTHLY` / `AT_MATURITY`; basis `PRINCIPAL_PERCENT` / `FIXED_WEIGHT_MG` / `RUPEE_PAISE` |

### Benefits

`BenefitType`:

- `MATURITY_GOLD_CREDIT`: a gold bonus at maturity.
- `FIXED_BONUS_AMOUNT`: either `FLAT` or `PERCENT_OF_PAID` (rounded down).
- `ONE_FREE_INSTALLMENT`: equals one instalment amount for **fixed** schemes.
- `TEXT_ONLY`: display only.

Eligibility knobs: `requireAllInstallmentsPaid`, `maxAllowedDefaults`, `minMonthsCompleted`. Making-charge waivers are **not** a benefit type; they live in `schemePurchaseRules.makingChargeWaiver` (`FULL`, `PERCENT`, or `FIXED`, with an optional cap and channel `BRANCH` / `ONLINE` / `BOTH`) and apply when spending a scheme on jewellery.

### Locked business decisions (`docs/LOCKED_BUSINESS_DECISIONS.md`)

1. Flexible capped contributions are optional maximums. They **never** create dues, overdue records, defaults, or due reminders.
2. Paid money and accrued gold stay in the ledger forever. Only unused allowance expires at cycle end.
3. An underfunded flexible cycle affects benefit eligibility only if `requireAllInstallmentsPaid` is set.
4. Paying all fixed instalments early does **not** mature the scheme early.
5. Flexible online payments use `PaymentIntent` reservations.
6. Gateway initiation creates a `PENDING` `Payment`; verified success converts that same record and posts the ledger entry.
7. (Legacy) Passbook-image failure falls back to a text template.
8. Gold benefits use the latest rate effective on or before the maturity date.
9. Exports are capped at a 5-year range with no row cap.
10. `EXTEND_FLEXIBLE_PHASE` is rejected.

### Scheme state machine (`SchemeStatus`)

```text
            (COLLECT_NOW)                       (START_NEXT_CYCLE)
  enrol ──► PENDING_PAYMENT ──first payment──► ACTIVE ◄── enrol
               │                                 │
     grace expiry (~168h)               flexible lock │ overdue > maxAllowedDefaults (fixed)
               ▼                                 ▼                 ▼
       ENROLMENT_EXPIRED                       LOCKED          DEFAULTED
                                                 │                 │
                               maturity job (calendar + rules) ────┘
                                                 ▼
                                              MATURED ──redemption complete──► REDEEMED
  any open status ──premature closure complete──► CLOSED_PREMATURE
```

| Transition | Performed by |
|---|---|
| Enrol → `PENDING_PAYMENT` / `ACTIVE` | `createEnrolmentInSession` (`scheme.service.js`) |
| `PENDING_PAYMENT` → `ACTIVE` | `activateSchemeAfterAllocatedFirstPayment` (`src/lib/scheme-activation.js`) |
| `PENDING_PAYMENT` → `ENROLMENT_EXPIRED` | `src/lib/pending-enrolment-expiry.js` via the `expire-payments` job |
| → `LOCKED` (flexible capped) | `applyFlexibleLock` (`scheme.service.js`), job `apply-flexible-locks` |
| → `DEFAULTED` | `runDefaultingBatch` (`scheme-maintenance.service.js`) |
| → `MATURED` | `runMaturityTransitionBatch`; one-time gold credits in `one-time-gold-benefit.service.js` |
| → `REDEEMED` / `CLOSED_PREMATURE` | `transitionRedemption` (`redemption.service.js`), or full online shop spend |

Instalment statuses are `PENDING`, `DUE`, `PARTIALLY_PAID`, `PAID`, `OVERDUE`, `WAIVED`. Cycle statuses are `UPCOMING`, `PARTIALLY_PAID`, `PAID`, `EXPIRED`.

### Enrolment

`validateEnrolment` and `enrol` in `scheme.service.js` check:

- the plan is `ACTIVE` and within its window and `maxEnrolments`;
- the customer is `ACTIVE`;
- KYC is `VERIFIED` if mandatory (`src/lib/kyc-policy.js`);
- the one-active-scheme policy (`src/lib/tenant-enrolment-policy.js`);
- branch availability and amount rules.

Enrolment runs in a transaction with an `EnrolmentOperation` idempotency record and optional per-customer serialization. Enrolment numbers are `ENR-` plus a per-tenant sequence.

- **Admin/staff**: `POST /admin/schemes/enrol` or `POST /staff/...`, with `firstInstallmentAction` of `RECORD_MANUAL_PAYMENT` or `CREATE_PAYMENT_LINK`.
- **Customer self-enrol**: `POST /app/schemes/enrol` (`customerEnrolWithCheckout`). It needs tenant self-enrol enabled, the plan feature, and plan availability. It creates the scheme, then a `PaymentIntent` (flexible) or `PaymentLink` (fixed), and starts PhonePe **after** the commit. An unpaid `PENDING_PAYMENT` scheme for the same plan and amount is reused instead of duplicated.

### Collecting payments

- **Counter / agent**: `POST /admin/payments` or `/staff/payments` → `recordPayment` (`payment.service.js`). Manual modes: `CASH`, `CARD`, `UPI`, `BANK_TRANSFER`. Gold-weight plans need today's 22K rate. A payment that rounds to zero weight is rejected.
- **Ledger posting**: `INSTALLMENT_PAYMENT` or `FREE_WINDOW_PAYMENT`, with a per-scheme sequence (unique `tenantId + schemeId + sequence`). Reversals post `REVERSAL` entries.
- **Receipts**: `GET .../payments/:paymentId/receipt` (`src/lib/scheme-payment-receipt-pdf.js`), available to admin, staff, and the customer app.
- **Online payments**: see section 9.

### Cash custody and handover (`src/services/cash.service.js`)

1. Cash payments increase the collector's custody (`CashStaffCustody`).
2. The agent creates a `CashHandover` (`PENDING`) for no more than their available custody.
3. The branch either accepts (`ACCEPTED`, permission `cash.handover.accept`), rejects (`REJECTED`), or flags a mismatch (`DISCREPANCY`), which is then resolved. Agents may cancel while the handover is pending (`CANCELLED`).
4. Shortfalls and overages post immutable `CashAdjustment` entries.

### Redemption and closure (`src/services/redemption.service.js`)

1. `GET .../settlement-preview` computes the value and any blockers: not matured, an ecommerce hold, KYC, and so on.
2. `POST .../redeem` (maturity) or `.../close-premature` creates a `Redemption` in `REQUESTED`, `PENDING_APPROVAL`, or `APPROVED`. Only one open redemption per scheme is allowed.
3. Approve, reject, or complete through `transitionRedemption`. Completion posts `REDEMPTION_DEBIT` and penalty entries and sets the scheme to `REDEEMED` or `CLOSED_PREMATURE`.
4. Redemption modes: `CASH`, `GOLD_HANDOVER`, `PURCHASE_ADJUSTMENT`. Gold handover uses a release-OTP flow: staff release the OTP, and the customer sees it at `GET /app/redemptions/:id/handover-otp`.
5. Premature penalty: `NONE`, `FLAT`, or `PERCENT_OF_PAID` (`src/lib/scheme-closure-penalty.js`). Benefit treatment is `FORFEIT` or `FULL`.
6. Cash settlement for gold-weight plans: `GOLD_VALUE` (default) or `PAID_AMOUNT` (`src/lib/cash-settlement-basis.js`).
7. Customers can request redemption with `POST /app/schemes/:id/redemption-request`.
8. **Counter trades** (`docs/COUNTER_TRADES.md`, `src/lib/counter-trade.js`) are separate from instalments. They are assisted digital-gold or shop trades at the counter.

### Maintenance and reminders

Repeatable jobs (all times IST):

| Job | When | Handler |
|---|---|---|
| `maturity` | 00:05 | `runMaturityMaintenance` |
| `due-installments` | 00:08 | Fixed instalments → `DUE` |
| `overdue` | 00:10 | → `OVERDUE` after grace |
| `expire-flexible-capacity` | 00:15 | Unused cycle capacity → `EXPIRED` |
| `defaulting` | 00:20 | → `DEFAULTED` |
| `apply-flexible-locks` | 00:25 | Flexible → `LOCKED` / `CAPPED` |
| `payment-reminders` | hourly | `runReminderScheduler` (`reminder-scheduler.service.js`, `src/lib/reminder-*.js`) |
| `expire-payments` | every 60s | Payment-intent and pending-enrolment expiry |

Reminders respect a 09:00–20:00 IST send window, per-customer daily push caps, and dedupe keys on `Message`. Capped flexible cycles never get due or overdue reminders.

### Key routes

- Admin customers (`admin-customers.routes.js`): CRUD, KYC submit/verify, block/unblock, nominee, notes, statement, audit events, `check-mobile`, and per-customer schemes/payments/messages/ecommerce.
- Admin schemes (`admin-schemes.routes.js`): `/admin/scheme-plans*` (CRUD, preview-schedule, activate/deactivate/duplicate, stats), `/admin/schemes*` (enrol, list, detail, ledger, passbook, payable range, maturity projection, settlement preview, redeem, close-premature, recompute), `/admin/payments*`, `/admin/payment-links*`, `/admin/redemptions*`.
- Admin operations (`admin-operations.routes.js`): cash overview, balances, handovers, adjustments; grievances; push broadcasts; payment poll/reconcile; post-settlement refund cases.
- Staff (`staff.routes.js`): home, customers, KYC uploads, plans, enrol, scheme detail, payments, links, QR sessions, collections summary, cash and handovers, dues/overdues, grievances, gold rate, devices.
- Customer app (`app.routes.js`): `/app/scheme-plans*`, `/app/schemes*` (enrol, pay, payment intents, SDK order, passbook, payable range, settlement preview, redemption request), `/app/payments*`, profile/KYC/nominee/notifications/grievances.

### Models

`SchemePlan`, `Scheme`, `LedgerEntry` (`scheme.models.js`); `Customer` (`customer.model.js`; unique mobile and customer number per tenant, `searchKeys` for fuzzy search); `Payment`, `PaymentLink`, `PaymentIntent` (`payment.models.js`); `CashHandover`, `CashAdjustment`, `CashStaffCustody`, `Redemption`, `Message`, `GoldRate` (`operations.models.js`); `EnrolmentOperation`; `Counter`.

### Gotchas

- `ONE_FREE_INSTALLMENT` on **flexible** schemes computes to **₹0** in `src/lib/scheme-benefit.js`, while the locked-decisions doc says it should equal one cycle cap. Confirm with the product owner before "fixing" either side.
- Manual payments are blocked while an active fixed payment-link reservation exists.
- A gateway success that arrives after `ENROLMENT_EXPIRED` goes to review (`src/lib/late-enrolment-payment-review.js`); it never silently reactivates the scheme.
- An active ecommerce scheme hold blocks counter maturity payout (`ECOMMERCE_SCHEME_HOLD_ACTIVE`).

**Tests:** `scheme-lifecycle`, `collection-schemes`, `enrolment-*`, `customer-enrol-*`, `flexible-*`, `fixed-payment-*`, `maturity-*`, `redemption*`, `cash*`, `payments*`, `ledger-sequence-concurrency`, `plan-enrolment-capacity-concurrency`, `closure-phase*`.
**Docs:** `LOCKED_BUSINESS_DECISIONS.md`, `FLUTTER_AIRA_COLLECTION_SCHEMES.md`, `SCHEME_SHOP_REDEMPTION_EDGE_CASES.md`, `COUNTER_TRADES.md`.

---

## 9. Module: Payments, PhonePe, webhooks, refunds, settlement

### Three payment surfaces, one gateway

| Surface | Local record | Merchant order ID prefix | Finalizer |
|---|---|---|---|
| Scheme instalment (flexible) | `PaymentIntent` + pending `Payment` | `pmi_…` | `finalize-gateway-success.service.js` → `recordPayment` |
| Scheme (fixed / link / QR / public pay) | `PaymentLink` + pending `Payment` | `plk_…` | same |
| Ecommerce order / booking | `EcommercePaymentAttempt` | `epay_…` | `ecommerce-payment-finalize.service.js` |
| Digital-metal buy | `DigitalMetalBuyPaymentAttempt` | `dmpay_…` | `digital-metals-buy-finalize.service.js` |
| Digital-metal redemption charge | redemption payment attempt | `dmrpay_…` | `digital-metals-redemption-charge-finalize.service.js` |

Refund ID prefixes: `pref_` (scheme), `epayref_`, `dmref_`, `dmrref_`. The webhook worker routes callbacks by these prefixes.

Statuses (`src/constants/enums.js`):

- `PaymentIntentStatus`: `PENDING`, `SUCCEEDED`, `FAILED`, `EXPIRED`, `CANCELLED`
- `PaymentStatus`: `PENDING`, `SUCCESS`, `FAILED`, `AMOUNT_MISMATCH_PENDING_REVIEW`, `UNALLOCATED_PENDING_REVIEW`, `PARTIALLY_REFUNDED`, `REVERSED`
- `LinkStatus`: `CREATED`, `SENT`, `OPENED`, `PAID`, `EXPIRED`, `CANCELLED`

### Checkout channel (`src/lib/phonepe-customer-checkout-init.js`)

The client sends `X-Checkout-Channel`:

- `sdk`: a PhonePe SDK token for the native app.
- `hosted`: a redirect URL for the web.
- `auto` or omitted: decided by `X-Platform` (android/ios → SDK, otherwise hosted).

Hosted URLs go stale. They are reused for at most **2 minutes** (`PHONEPE_HOSTED_REOPEN_MAX_MS` in `payment.service.js`); after that, a fresh merchant order is created. An SDK token can never be reused for a hosted request. Because Safari doesn't return to the app on iOS, a push with a "tap to return" notice is sent (`src/lib/ios-payment-return-notice.js`).

### Credentials

- MAIN credentials are in `tenant.integrationSecrets.phonepe`. Optional per-branch accounts are in `phonepeBranchAccounts[]`; a branch account is used only if it is active, verified, and has credentials (`src/lib/phonepe-gateway-account.js`).
- The chosen `gatewayAccountKey` (`MAIN` or `branch:<branchId>:<accountId>`) is stamped on the record **before** calling PhonePe.
- SDK clients are cached per tenant, credential, and version. Don't use PhonePe's process-wide singleton (`docs/PHONEPE_MIGRATION.md`).

### Webhook pipeline

1. `POST /api/v1/webhooks/phonepe/:tenantId` (production, per jeweller) or `POST /api/v1/webhooks/phonepe` (one shared sandbox URL; the tenant is resolved from the order ID).
2. The raw body is checked against the size limit. Auth is verified against MAIN plus every branch credential set. Failures are stored as `WebhookEvent` with status `SIGNATURE_FAILED`.
3. The event is persisted with dedupe (unique `tenantId + provider + providerEventId`, plus alias and semantic dedupe). Duplicates are not re-queued.
4. The event is enqueued on the `webhooks` queue (job `phonepe`, `jobId = event._id`, 5 attempts).
5. The worker (`processWebhook` in `src/workers/processors.js`) claims a lease, normalizes the payload (`src/lib/phonepe-webhook-payload.js`), and routes by order-ID prefix and event type:
   - `completed` → the domain finalizer. The amount is validated first; a mismatch goes to `AMOUNT_MISMATCH_PENDING_REVIEW`.
   - `attempt failed` → logged only.
   - `terminal failed` → domain handler or `applyTerminalGatewayFailure`. It is ignored if the record is already `SUCCESS`, because webhooks can arrive out of order.
   - `refund` → the domain refund handler.
   - unknown → `phonepe-unsupported-callback.service.js`.
6. The event is marked `COMPLETED` and the raw body stripped. Failures retry, then move to `DEAD_LETTER` with an alert. The platform can retry them via `/platform/webhook-failures/:id/retry`.

### Safety nets

- **Reconcile jobs**: `phonepe-reconcile` (schemes), `ecommerce-payment-reconcile`, and `digital-metals-payment-reconcile`, each every 120 seconds. They pick up stale pending records under a lease and call `getOrderStatus`. Exhausted records are flagged `requiresReview`.
- **Expiry** (`payment-expiry.service.js`) **reconciles first**, then expires only if the payment is still non-terminal. This avoids killing a payment that succeeded but reported late.
- **Manual poll**: `POST /admin/payments/:paymentId/poll-status`, and `POST /admin/payments/:paymentId/reconcile` (with `forceReplay`).
- **Needing attention**: `GET /admin/payments/needing-attention` merges ecommerce and digital-metal payment exceptions.
- **Uncertain initiation**: when the PhonePe call may have succeeded but the response was lost, ecommerce and digital-metal attempts get `initiationUncertainAt` and continue reconciling.

### Refunds (schemes)

`POST /admin/payments/:paymentId/refunds` (permission `payment.reverse`, idempotent):

1. Inside a transaction, the refundable balance is reserved atomically with `$expr`, and a `PaymentRefund` is created as `PENDING`.
2. Outside the transaction, PhonePe `refund` is called. The status moves to `PENDING_RECONCILIATION` or `ACCEPTED`.
3. When the webhook or reconcile reports completion, a `REVERSAL` ledger entry is posted and the payment becomes `PARTIALLY_REFUNDED` (or net zero).
4. If the scheme is already `MATURED`, `REDEEMED`, or `CLOSED_PREMATURE`, a `PostSettlementRefundCase` is opened for ops to resolve as `RECOVERABLE`, `WRITE_OFF`, or `OTHER`.

### Gateway settlement

This is ops reconciliation of PhonePe bank statements against internal captures and refunds, per IST business day and per gateway account. It is **not** customer checkout. Models are `SettlementRun`, `SettlementItem`, and `SettlementMismatch` (`gateway-settlement.models.js`). Routes are under `/admin/gateway/settlement-runs*`, and the daily job is `gateway-settlement` (00:35 IST).

### Idempotency middleware

`src/middlewares/idempotency.middleware.js` and `src/services/idempotency.service.js`:

- The header `X-Idempotency-Key` must be 8–128 characters.
- Records are scoped by `tenantId + actorId + endpoint + key`, with a body hash.
- States: `PROCESSING` (5-minute lease with heartbeat), then `COMPLETED`, which stores the response.
- A replay returns the stored response with `X-Idempotent-Replay: true`. The same key with a different body returns `409 IDEMPOTENCY_KEY_REUSED`.
- Records live in `IdempotencyRecord` with a TTL.
- Some routes check idempotency inside the service instead. For example, `POST /app/shop/orders/:orderId/payment-intents` stores the key on the attempt.

**Tests:** `phonepe-*`, `webhook-*`, `gateway-*`, `post-settlement-*`, `idempotency-resource-binding`, `p6-payments-needing-attention`, `payments-phase2`, `ecommerce-payment-*`, `digital-metals-idempotency`, `ios-payment-return-notice`.
**Docs:** `PHONEPE_MIGRATION.md`, `PHONEPE_PRODUCTION_ACTIVATION_HANDOFF.md`, `branch-phonepe-accounts.md`, `FLUTTER_PHONEPE_INTEGRATION.md`, `FLUTTER_CHECKOUT_CHANNEL_INTEGRATION.md`, `FLUTTER_HOSTED_PAYMENT_RETURN.md`, `HANDOFF_X_CHECKOUT_CHANNEL_2026-11-06.md`, `PRODUCTION_REMEDIATION_2026-10-30.md`.

---

## 10. Module: Ecommerce (jewellery shop)

**Gate:** the plan feature `ecommerce` **and** `tenant.operations.ecommerceEnabled` (`src/lib/ecommerce-access.js`). Admin routes are in `admin-ecommerce.routes.js` (`/admin/ecommerce/*`). Customer routes are under `/app/shop/*` and `/app/home/banners`. Assisted counter orders are under `/admin/customers/:customerId/ecommerce/*`. **There are no ecommerce routes in `staff.routes.js` or `public.routes.js`.**

### Catalogue and pricing

- Models (`src/models/ecommerce.models.js`): `EcommerceCategory`, `EcommerceProduct` (`DRAFT` / `PUBLISHED` / `ARCHIVED`), `EcommerceBanner`, `EcommerceGoldRate` (18K/22K/24K, immutable), `EcommerceTaxSettings`, `EcommercePromotionCampaign`. There is **no variant model** and no merchandising-collection model. In ecommerce reports, "collections" means cash collected.
- `priceMode: FIXED` uses an all-inclusive base or sale price.
- `priceMode: GOLD_RATE_BASED` (`src/lib/ecommerce-pricing.js`):
  1. Gold value = round-half-up(weight mg × rate per gram ÷ 1000).
  2. Making charge: `FIXED_PAISE`, `PER_GRAM_PAISE`, or `PERCENT_OF_GOLD`. Offers apply **only to the making charge**.
  3. Add stones and other charges.
  4. Add the tax estimate.
- Gold rates older than 7 days block checkout with `GOLD_RATE_STALE`.
- Checkout tax: `EcommerceFulfilmentSettings.checkoutTaxConfig` decides intra-state vs inter-state lines by place of supply (`src/lib/ecommerce-place-of-supply.js`). For delivery the destination state comes from the address; for pickup it is the store's state. Checkout is blocked until tax readiness and store policies (shipping, returns, cancellation) are configured.

### Stock

- `EcommerceInventory` is either `QUANTITY_TRACKED` or `MADE_TO_ORDER`. Available stock = on hand − active reservations (`src/lib/ecommerce-inventory.js`).
- Reservations (`EcommerceStockReservation`) are owned by a **quote** (expires with the quote), an **order** (transferred from the quote), or a **booking** (no TTL; held until the booking's lifecycle releases it).
- **The cart does not reserve stock; quotes do.** A customer's own active quote holds the last piece.
- Stock is consumed exactly once when an order is paid or COD is accepted (`consumeOrderStockReservationsOnce`, which writes `stockConsumptionEvidence`). Cancel or expiry releases reservations.
- Inventory uses optimistic locking: conflicts return `409 INVENTORY_BUSY`. Product IDs are sorted to avoid deadlocks.

### Purchase flow

```text
PUT /app/shop/cart ──► POST /app/shop/quotes (15-min TTL, reserves stock, snapshots prices)
     ──► POST /app/shop/orders (revalidates quote; consumes it)
           ONLINE: PENDING_PAYMENT (30-min window) ──► POST .../payment-intents ──► PhonePe ──► PAID (stock consumed)
           COD:    COD_PENDING_ACCEPTANCE (120-min window) ──► staff accept ──► PROCESSING (stock consumed)
     ──► PROCESSING ──► READY_FOR_PICKUP (pickup code) | SHIPPED (tracking) ──► DELIVERED
     ──► invoice PDF, returns, cancellations, refunds
```

- Quote statuses: `ACTIVE` → `EXPIRED`, `CANCELLED`, or `CONSUMED` (`src/lib/ecommerce-quote-lifecycle.js`). Before an order is placed, `src/lib/ecommerce-quote-revalidation.js` re-checks product versions, gold rates, tax and fulfilment versions, reservations, and COD eligibility. Any `REQUOTE_REQUIRED_CODES` failure forces the client to re-quote.
- `EcommerceOrderStatus`: `PENDING_PAYMENT`, `PAYMENT_EXPIRED`, `PAYMENT_FAILED`, `COD_PENDING_ACCEPTANCE`, `PAID`, `PROCESSING`, `READY_FOR_PICKUP`, `SHIPPED`, `DELIVERED`, `CANCELLED`, `REFUND_PENDING`, `REFUNDED`.
- Allowed transitions per actor (SYSTEM / STAFF / CUSTOMER) are declared in `src/lib/ecommerce-order-transitions.js`. COD accept/reject/expiry and scheme-approval paths are implemented in their own services rather than that map.
- Fulfilment helpers are in `ecommerce-order-fulfilment.service.js` and `ecommerce-order-fulfilment-compound.service.js`. Pickup uses sealed pickup codes; the customer confirms with `POST .../confirm-pickup`.
- Returns: `PENDING_REVIEW` → `APPROVED` / `REJECTED` → `RECEIVED` → `INSPECTED` → `RESOLVED` → `CLOSED`. Stock is restocked only when inspection is `APPROVED_FOR_RESALE` with `confirmRestockInventory`. Only one active return per order is allowed.
- Cancellations (`docs/ECOMMERCE_CANCELLATION.md`):
  - Customers cancel unpaid or COD-pending orders directly.
  - Paid, processing, and ready-for-pickup orders need a cancellation request: `PENDING_DECISION` → `APPROVED_PROCESSING` → `COMPLETED` or `REJECTED`.
  - Online refunds go through `REFUND_PENDING` and the refund allocator (`src/lib/ecommerce-refund-allocator.js`). Collected COD needs a manual refund record.

### Paying with a scheme (scheme shop redemption)

1. `GET /app/shop/quotes/:id/scheme-preview` splits the price between scheme value, cash, and making-charge waiver.
2. Placing the order calls `reserveSchemeForOrder` in the same transaction. The `EcommerceSchemeReservation` becomes `HELD` and a `Redemption` is created as `REQUESTED`. The jeweller may need to approve. Any residual amount is paid online.
3. While `HELD`, counter maturity payout for that scheme is blocked.
4. On **`DELIVERED`**, `settleLinkedOrderHold(..., "CONSUMED")` runs: the reservation becomes `CONSUMED`, the redemption `COMPLETED`, a `REDEMPTION_DEBIT` ledger entry is posted with `metadata.source = "ONLINE_SHOP"`, and the scheme may auto-close to `REDEEMED`.
5. Cancel or expiry releases the hold (`RELEASED`). COD cannot be combined with scheme checkout.

### Advance booking (`ecommerce-booking*`)

A customer pays an advance to reserve one quantity-tracked piece for branch pickup, then pays the balance.

- `EcommerceBookingStatus`: `PENDING_ADVANCE` → `CONFIRMED` → `BALANCE_PENDING` → `CONVERTED` (to a paid order), or `CANCELLED` / `EXPIRED`.
- Policies are immutable published versions assigned per product, category, or branch. They define the advance (percent or fixed), the rate rule (`BOOKED_RATE`, `BILLING_DAY`, or `LOWER_OF_BOOKED_AND_BILLING_DAY`), payment windows, and the cancellation fee.
- Booking payments require the env flag `ECOMMERCE_BOOKING_PAYMENTS_ENABLED`. The expiry job runs every 60 seconds; reminders run every 5 minutes.

### COD and courier remittance (`docs/ECOMMERCE_COD.md`)

COD is for delivery only and is gated by pincode. Delivery, courier collection, and bank remittance are three separate events. Remittance moves through `NOT_DUE` → `OWED` → `BATCH_PENDING` → `BANK_RECONCILED` or `DISCREPANCY`, using `EcommerceCodRemittanceBatch` and `EcommerceCodRemittanceLine`. There is no live courier API integration yet.

### Promotions, banners, assisted orders, outbox

- **Banners**: admin CRUD and publish; customers read `/app/home/banners` and `/app/shop/banners`.
- **Promotions**: FCM campaigns on product or category publish, or offers, built on PushBroadcast fan-out (`docs/ECOMMERCE_PROMOTION_FCM.md`).
- **Assisted counter orders**: `/admin/customers/:customerId/ecommerce/counter/{options,quote,orders}` with permission `ecommerce.assisted.order` (`ecommerce-assisted-order.service.js`). Payment mode is `CASH`, `UPI`, or `CARD`, using a `COUNTER` attempt that finalizes to `PAID`.
- **Workspace summary**: `GET /admin/ecommerce/summary`. **Order list filters** are in `src/lib/ecommerce-admin-order-list-query.js`.
- **Commerce outbox**: `src/lib/ecommerce-commerce-outbox.js`, with topics `ecommerce.payment.succeeded|failed|expired`, `ecommerce.refund.completed`, `ecommerce.fulfilment.milestone`, and `ecommerce.order.updated`. It is processed by `src/lib/ecommerce-outbox-processor.js` into customer pushes.
- **Expiry jobs** (every 60s): `ecommerce-quote-expiry`, `ecommerce-order-payment-expiry` (skipped while a payment is in flight), `ecommerce-cod-acceptance-expiry`, `ecommerce-booking-expiry`, `ecommerce-promotion-maintenance`.

### Ecommerce permissions

`ecommerce.read`, `ecommerce.write`, `ecommerce.fulfilment.operate`, `ecommerce.payment.operate`, `ecommerce.refund.operate`, `ecommerce.booking.operate`, `ecommerce.booking.policy.publish`, `ecommerce.assisted.order`, `ecommerce.booking.fee.waive` (owner only).

### Gotchas

- `successfulPaymentAttemptId` is **not** the total paid. Use `paymentAllocations`, because bookings have an advance and a balance.
- COD accept consumes stock before the cash is collected.
- An edge-cases doc says the scheme ledger debit happens "only at branch". That is stale: online shop debits are posted at delivery.

**Tests:** `ecommerce-*` (around 100 files), `p2-ecommerce-fulfilment`, `p3-ecommerce-cod-fulfilment`.
**Docs:** `ECOMMERCE_API_CONTRACT.md`, `ECOMMERCE_PRICING_CONTRACT.md`, `ECOMMERCE_ADMIN_WORKSPACE_CONTRACT.md`, `ECOMMERCE_CUSTOMER_APP_GUIDE.md`, `ECOMMERCE_COD.md`, `ECOMMERCE_CANCELLATION.md`, `ECOMMERCE_PROMOTION_*.md`, `ECOMMERCE_ACTIVATION_CHECKLIST.md`, `ADVANCE_BOOKING_PAYMENT_SCHEMA_ROLLOUT.md`, `FLUTTER_SCHEME_SHOP_REDEMPTION.md`.

---

## 11. Module: Digital metals (Digi Gold / Silver)

Customers buy an **entitlement** to gold or silver held by the jeweller, sell it back for INR, or redeem it as physical coins or bars. There is no external bullion provider. Code: `src/services/digital-metals*.service.js`, `src/lib/digital-metals-*.js`, `src/models/digital-metals.models.js`, `src/routes/admin-digital-metals.routes.js`, and the digital-metals section of `app.routes.js`. **Staff routes have no digital-metals endpoints**; counter trades are admin routes with permission `digital-metals.assisted.trade`.

### Units and gating

- **Weights are `quantityUg` (micrograms)**, not mg (`UG_PER_G = 1_000_000` in `src/lib/digital-metals-quote-engine.js`). Money is in paise.
- Metals are `GOLD` and `SILVER`, identified by `(metal, finenessPpm)` (default 999000).
- Trading is active when the plan includes `digitalMetals`, `operations.digitalMetalsEnabled` is on, and trading is not paused by the tenant or the platform.
- The enriched capability (`src/lib/digital-metals-capability-build.js`) additionally requires a platform-approved tax profile, published terms, and a fresh rate for every asset. Only then are `canPlaceNewBuy`, `canPlaceNewSell`, and `canPlaceRedemption` true. Viewing holdings stays possible when trading is blocked.
- Middleware: `src/middlewares/digital-metals.middleware.js`.

### Rates and quotes

- The jeweller publishes `DigitalMetalRateVersion` rows (manual) with a customer buy rate and sell rate per gram. Publishing rejects sell > buy. There is **no** fallback to scheme or ecommerce rates, and auto-rates do not cover digital metals.
- Settings versions hold fees (`NONE`, `FLAT_INR`, `PERCENT`), tax lines, quote TTLs (900s), sell approval TTL (1800s), and max rate age (86400s). A stale rate returns `STALE_RATE`.
- A buy quote takes either `BUDGET_INR` or `QUANTITY_UG`. Accepted quotes freeze a snapshot.

### Wallet and ledger

`DigitalMetalWallet` (one per customer, metal, and fineness) holds `heldUg`, `reservedUg`, and `pendingBuyUg`. `DigitalMetalJournal` is **immutable** with unique `walletId + sequence` and a unique idempotency key. Lots support FIFO reservation. Spending always goes reserve → commit. Service: `digital-metals-ledger.service.js`.

### Buy

1. `POST /app/digital-metals/quotes/buy`.
2. `POST /app/digital-metals/buy-orders` creates the order as **`PAYMENT_PENDING`**. The schema default `QUOTE_ACCEPTED` is not what the code writes.
3. `POST .../buy-orders/:orderId/payment-intents` creates a `dmpay_` attempt and calls PhonePe outside the transaction.
4. Success via webhook, reconcile, or test harness runs `finalizeDigitalMetalBuyPaymentSuccess`: `PAYMENT_VERIFIED` → **`CREDITED`**, exactly once. Late or duplicate success goes to `REFUND_REVIEW` with a payment exception.
5. An outbox event generates the invoice PDF (`invoiceStatus` becomes `READY`).

`BuyOrder.status`: `QUOTE_ACCEPTED`, `PAYMENT_PENDING`, `PAYMENT_VERIFIED`, `CREDITED`, `EXPIRED`, `PAYMENT_FAILED`, `REFUND_REVIEW`, `REFUNDED`.

### Sell

1. `POST /app/digital-metals/quotes/sell`.
2. `POST /app/digital-metals/sell-orders` reserves metal; the order is `RESERVED`.
3. `POST .../sell-orders/:id/confirm` with a verified bank destination **auto-executes** in one transaction: the reservation is committed (debit), a `DigitalMetalPayable` (`OPEN`) is created, and the order becomes **`PAYABLE_OPEN`**. The `EXECUTED` status exists in the enum but is rarely written.
4. Payouts are maker-checker: `PENDING_APPROVAL` → `APPROVED` → `SUBMITTED` → `SETTLED`, `FAILED`, or `UNKNOWN`. Only one in-flight payout per payable is allowed. Counter sells can use cash payout instead.
5. Unconfirmed `RESERVED` orders expire and release the reservation (job `digital-metals-reservation-expiry`, plus inline sweeps).

### Redemption (physical)

1. The customer picks a catalogue item, gets a redemption quote, and places an order. Metal is reserved; the order is `CHARGE_PENDING`, or `CHARGE_PAID` if there are no charges.
2. Charges are paid through PhonePe (`dmrpay_`). Paying the charge **never** adds metal.
3. Fulfilment (staff, optimistic `expectedVersion`):
   - `CHARGE_PAID` → `FULFILMENT_ACCEPTED` → `PACKING`.
   - Delivery: → `DISPATCHED` → `COMPLETED`, with an optional `INVESTIGATION` path that ends in a return-cancel or replacement dispatch.
   - Pickup: → `PICKUP_READY` (with pickup code) → `COMPLETED`.
   - Cancel is allowed before dispatch.
4. Handover commits the reservation once and writes a `DigitalMetalPhysicalOutEvent`.

### Operations

- **Risk holds** (`DigitalMetalCustomerRiskHold`) can block sell or redemption.
- **Procurement entries** and the **hedge book** (`GET /admin/digital-metals/hedge/live`, `docs/P5_HEDGE_BOOK.md`) are jeweller bookkeeping. They never gate a customer purchase.
- **Documents** (`DigitalMetalDocumentArtifact`): charge receipts, handover receipts, sell acknowledgements, payout receipts, and metal statements.
- **Outbox** (`DigitalMetalOutboxEvent`, `src/lib/digital-metals-outbox.js`) is dispatched by `digital-metals-outbox-dispatch` and change-stream wake-ups. `digital-metals-notification-intent-reconcile.service.js` repairs missing intents.
- **Work queue**: `GET /admin/digital-metals/operations/work-queue` can retry outbox events or documents. These retries never re-run financial settlement.

### Digital-metals permissions

`digital-metals.read`, `.settings.write`, `.rates.write`, `.sell.approve`, `.payout.record`, `.payout.approve`, `.assisted.trade`, `.risk.manage`, `.redemption.fulfil`, `.procurement.write`, `.procurement.approve`, `.report.read`, `.adjustment.write`.

**Tests:** `digital-metals-phase1` through `phase11*`, `digital-metals-auto-accept*`, `digital-metals-sell-maintenance`, `digital-metals-idempotency`, `p1-digital-metals-sell-payment`, `p4-digital-metals-buy-redemption-fulfilment`, `p5-daily-hedge-book`.
**Docs:** `DIGITAL_METALS_SPEC.md`, `DIGITAL_METALS_API_CONTRACT.md` (its `DM-BUY-` order-ID wording is stale; the code uses `dmpay_`), `P5_HEDGE_BOOK.md`, `P6_QUEUES_NAV.md`, `P7_CUSTOMER_MOBILE.md`, `SwarnaGrow_Digital_Metals_Cursor_Playbook.md` (repo root).

---

## 12. Smaller modules

### 12.1 Gold leasing

Customers lock part of their Digi Gold wallet for a fixed term and earn a monthly bonus, measured in basis points of the lease value and credited as gold.

- **Files**: `admin-gold-lease.routes.js`, `gold-lease.controller.js`, `gold-lease.service.js`, `gold-lease.models.js` (`GoldLeaseSettings`, `GoldLease`, `GoldLeaseScheduleLine`), `src/lib/gold-lease-schedule.js`, `gold-lease.middleware.js`.
- **Gate**: the plan feature `goldLease` (off by default; enabled through `POST /platform/tenants/:id/gold-lease`) **and** Digi Gold entitlement. New leases also need Digi Gold trading to be active. The `allowExisting` middleware lets tenants that already have leases keep reading and closing them even after the feature is turned off.
- **Flow**:
  - The lease quotes at the Digi Gold buy rate and reserves the wallet (`purpose: LEASE`).
  - Schedule lines are `STUB_PLUS_MONTH`, `MONTH`, `FINAL_STUB`, and `EARLY_CLOSE`.
  - Staff credit due lines. Bonus paise are converted to µg at the current buy rate, **rounded down**.
  - Early close cancels future lines and optionally pays the accrued bonus.
  - The hourly `gold-lease-maturity` job matures leases and releases the reservation.
- **Routes**: `/admin/gold-lease/*` (permissions `gold-lease.read`, `gold-lease.manage`, `gold-lease.settings.write`) and `/app/digital-metals/leases/*`.
- **Tests**: `gold-lease.test.js`, `gold-lease-schedule.unit.test.js`.

### 12.2 Aira gold board and sell quotes

- **Files**: `src/lib/akgsma-board.js` (HTML scraper for akgsma.com), `src/services/aira-gold.service.js`, `aira.models.js` (`AiraGoldBoardReading`, which is global with no tenant; `AiraSellQuote`), `src/lib/aira-sell-quote.js`, `src/lib/daily-22k-history.js`.
- **Public endpoints** (open CORS): `GET /public/aira/gold-rate`, `POST /public/aira/sell-quotes`. Sell quotes are tied to the tenant with code **`AIRA`**, take a fixed 3% service charge, and trigger a staff alert.
- **Admin**: `GET /admin/aira/sell-quotes` and `POST .../:quoteId/contact`, restricted by `requireAiraTenant`.
- **Behaviour**: board refresh is skipped if the last fetch was under 15 minutes ago. When parsing fails, the last stored board is returned as stale.
- **Tests**: `aira-gold-board.test.js`.

### 12.3 Gold rates and auto-rates

There are **three separate rate systems**:

| System | Model | Used by |
|---|---|---|
| Scheme 22K rate | `GoldRate` (`operations.models.js`): calendar `effectiveDate`, optional `branchId` | Scheme payments, maturity (`src/lib/gold-rate-lookup.js`; a branch rate wins over the tenant-wide rate) |
| Ecommerce rates | `EcommerceGoldRate`: per purity, `effectiveAt` | Ecommerce pricing |
| Digi Gold rates | `DigitalMetalRateVersion`: buy and sell rates | Digital metals, gold leasing |

**Auto-rates** (`src/services/auto-rates.service.js`, `docs/auto-rates.md`) keep AKGSMA and add Nebula city rates:

- `auto-rates-sync` still runs every 10 minutes from 08:00 to 20:50 IST for tenants that stay on the AKGSMA board.
- `nebula-rates-sync` runs every 10 minutes from 08:00 to 22:50 IST. The jeweller picks a city (default Ernakulam) and how often their own rate is rewritten. Stored Nebula prices are before GST.
- Scheme uses 22K. The store can follow 18K/22K from either source, and 24K from Nebula. Digital gold can follow Nebula 24K; silver stays manual.
- Rows are written with `source: AKGSMA_AUTO` or `NEBULA_AUTO` plus an optional margin. A **manual rate for today is never overwritten**.
- Settings live in `tenant.settings.autoRates`. Rate-change pushes go through `gold-rate-notification.service.js`. Nebula pushes at most once a day.
- **Tests**: `auto-rates`, `nebula-auto-rates`, `gold-rate-history`, `gold-rate-notification*`.

### 12.4 AI assistant ("Sidekick")

- **Routes**: `/admin/assistant/chat` (and `/chat/stream` over SSE), `/export`, `/conversations*`. Permission `report.read` (`report.export` for export).
- **Engine**: `ASSISTANT_ENGINE=agent` (default) uses Gemini function calling (`src/integrations/llm/gemini-agent.js`) with tools in `src/services/assistant/agent/tools.js`: `query_data`, `run_report`, `collection_trend`, `find_customer`, `customer_overview`, `help_articles`, `final_answer`. `router` is the older fixed-intent engine (`query-compiler.js`).
- **Safety**: tenant and branch scope are injected server-side. The semantic layer excludes KYC, bank details, and secrets. There is a daily question cap and a 2-minute Redis cache.
- **Models**: `AssistantConversation`, `AssistantMessage`, `AssistantUsageDaily`.
- **Environment**: `ASSISTANT_ENABLED`, `GEMINI_API_KEY`, `ASSISTANT_MODEL`, `ASSISTANT_MAX_STEPS`, `ASSISTANT_DAILY_QUESTION_LIMIT`.
- **Docs**: `docs/SIDEKICK_AGENT.md`. **Tests**: `assistant-*.test.js`.

### 12.5 Analytics, reports, exports

- **Routes** (`admin-analytics.routes.js`): `/admin/dashboard*`, `/admin/charts/:chartKey`, `/admin/collections/summary`, `/admin/reports/:reportKey` (and `/export`), `/admin/dues`, `/overdues`, `/defaulters`, `/maturities`, `/admin/exports*`, `/admin/audit-events`, `/admin/search`.
- **Report keys** (`src/services/report-builders/`): `COLLECTION`, `OUTSTANDING`, `ENROLMENT`, `STAFF_PERFORMANCE`, `SCHEME_REGISTER`, `DEFAULTER`, `MATURITY_REDEMPTION`, `GOLD_ACCRUAL`, `CUSTOMER_LEDGER`, `CASH_HANDOVER`, `REMINDER_DELIVERY`, `BRANCH_PERFORMANCE`, `SCHEME_PERFORMANCE`, `CUSTOMER_PERFORMANCE`, `ECOMMERCE_SALES`, `ECOMMERCE_ORDERS_FULFILMENT`, `ECOMMERCE_PRODUCTS`.
- **Exports**: an `ExportJob` is created, the `exports` queue builds CSV/XLSX/PDF and uploads it to S3, and the download link is short-lived. `src/lib/export-authority.js` snapshots the branch for branch-scoped roles so workers can't be tricked into exporting other branches. The cleanup job runs at 02:30 IST.
- **Tests**: `exports`, `export-branch-scope`, `report-limits`, `admin-reports`.

### 12.6 Data-backup emails

- **What**: optional scheduled or manual zip backups (Excel + JSON) per jeweller, stored privately in S3 and emailed as a link to `BACKUP_PAGE_BASE_URL/backup/<code>`.
- **Files**: `src/services/data-backup/*`, `data-backup.models.js` (`DataBackupRun`: `QUEUED` → `BUILDING` → `READY` → `SENT` / `FAILED`).
- **Jobs**: `data-backup-enqueue` at 05:00 IST feeds the `backups` queue. Public download verifies the link-token hash and issues a 15-minute signed URL. Sensitive fields (passwords, OTPs, tokens, gateway payloads) are stripped.
- **Requires**: SMTP settings.
- **Docs**: `docs/data-backup-emails.md`. **Tests**: `data-backup-*.test.js`.

### 12.7 Staff notifications (admin bell)

- **Files**: `src/services/staff-notifications/staff-alerts.js` (helpers called **after** business commits; they never throw), `staff-notification.service.js`, `staff-notification.models.js` (60-day TTL, `dedupeKey`, `readBy[]`), `src/realtime/staff-socket.js` (Socket.IO namespace `/staff`, Redis pub/sub channel `sg:staff-notify`).
- **HTTP**: `GET /admin/notifications`, `POST /admin/notifications/:id/read`, `POST /admin/notifications/read-all`. Visibility is filtered by each notification's required permission and branch.
- **Docs**: `docs/staff-notifications.md`. **Tests**: `staff-notifications.test.js`.

### 12.8 Uploads and storage

- **Flow**: presign → PUT bytes (directly to S3, or proxied through `/…/uploads/:id/content` to avoid bucket CORS) → complete (size and file-signature checks) → attach.
- **Files**: `upload.service.js` (purpose allow-lists and size limits), `src/integrations/storage.provider.js`, the `Upload` model.
- **Surfaces**: admin settings, ecommerce catalogue, push images, staff KYC, customer app, platform demo.
- Complete does not call an external malware scanner.

### 12.9 Grievances, search, legal pages, branding

- **Grievances** (`grievance.service.js`, model in `governance.models.js`): customer tickets with an SLA by priority, a message thread, and assign/priority/status actions. Admin permissions are `grievance.read`, `.assign`, `.reply`, `.resolve`. The `grievance-auto-close` job runs hourly and closes `RESOLVED` tickets after 7 days.
- **Search** (`src/lib/fuzzy-search.js`, `docs/typo-tolerant-search.md`): customer search tolerant of typos and Indian name spellings, used for ⌘K and customer lists. Older customers need `scripts/backfill-customer-search-keys.js`. Shop product search is a plain name search.
- **Legal pages**: `GET /public/legal/:tenantCode/:kind`, using a template or sanitized custom HTML set by the platform.
- **Custom branding**: a platform switch (`customBranding.enabled`) lets the jeweller admin show the shop's logo and colours (`GET /admin/branding/theme`). The login screen is never white-labelled.

### 12.10 Messaging and push

- **FCM**: `src/integrations/push.provider.js` and `src/lib/fcm-*.js` handle rate limits, token handling, and outcome classification. Device registration is in `device-registration.service.js`. Customer apps share one Firebase project (`docs/FCM_CUSTOMER_APP_INTEGRATION.md`).
- **Admin push broadcasts** (`push-broadcast.service.js`) fan out in chunks on the `maintenance` queue, with per-device delivery rows in `push-delivery.service.js`.
- **Customer notifications** (`customer-notification.service.js`) are created through the outbox.
- **WhatsApp was removed.** The worker fails any WhatsApp message with `WHATSAPP_REMOVED` (`docs/WHATSAPP_MESSAGING_REMOVAL_MAP.md`). Don't build new WhatsApp flows.
- **Customer realtime**: `src/realtime/customer-socket.js` (path `/realtime`, room `customer:{tenantId}:{customerId}`) pushes events such as handover OTPs and pickup codes.

---

## 13. Background work: queues, workers, schedulers, outbox

### Queues (`src/queues/index.js`, `src/workers/index.js`)

| Queue | Purpose | Concurrency |
|---|---|---|
| `messages` | Push delivery (FCM) | `MESSAGE_WORKER_CONCURRENCY` (40) |
| `webhooks` | PhonePe webhook processing | 10 |
| `outbox` | Transactional outbox → notifications/side effects | 20 |
| `exports` | Report exports | 2 |
| `backups` | Data-backup builds | `DATA_BACKUP_CONCURRENCY` (4) |
| `scheduler` | Daily/hourly scheme, rates, backups, settlement | 1 |
| `payments` | Payment expiry and reconciles | 2 |
| `maintenance` | Reclaims, ecommerce expiries, push fan-out, Digi Gold outbox | 2 |

Job processors are all in `src/workers/processors.js`.

### Transactional outbox and dispatcher

1. Services write domain changes **and** an outbox/message/webhook row in the **same** transaction.
2. `src/queues/dispatcher.js` (long-lived API only) runs `runDispatchCycle()` every 2 seconds. It lease-claims pending rows and enqueues BullMQ jobs with deterministic `jobId`s (`src/services/dispatch.service.js`, `src/lib/dispatch-lease.js`), batching fairly across tenants.
3. `src/queues/dispatch-triggers.js` adds a Mongo change stream so new high-priority rows (`dispatchPriority: 0`, e.g. payment pushes) are dispatched within milliseconds. Marketing broadcasts keep to the 2-second poll so they can't starve payment pushes. Toggle with `DISPATCH_CHANGE_STREAMS_ENABLED`.
4. The `dispatch-reclaim` and `webhook-reclaim` jobs recover expired leases.

### Repeatable jobs (`src/schedulers/repeatable-jobs.js` is the source of truth)

| Job | Queue | Schedule (IST) |
|---|---|---|
| `maturity` | scheduler | 00:05 daily |
| `due-installments` | scheduler | 00:08 daily |
| `overdue` | scheduler | 00:10 daily |
| `expire-flexible-capacity` | scheduler | 00:15 daily |
| `defaulting` | scheduler | 00:20 daily |
| `apply-flexible-locks` | scheduler | 00:25 daily |
| `gateway-settlement` | scheduler | 00:35 daily |
| `data-backup-enqueue` | scheduler | 05:00 daily |
| `payment-reminders` | scheduler | hourly |
| `grievance-auto-close` | scheduler | hourly |
| `gold-lease-maturity` | scheduler | hourly at :07 |
| `auto-rates-sync` | scheduler | every 10 min, 08:00–20:50 |
| `export-artifact-cleanup` | maintenance | 02:30 daily |
| `expire-payments` | payments | every 60s |
| `phonepe-reconcile`, `ecommerce-payment-reconcile`, `digital-metals-payment-reconcile` | payments | every 120s |
| `webhook-reclaim`, `dispatch-reclaim`, `push-broadcast-recover` | maintenance | every 60s |
| `ecommerce-quote-expiry`, `ecommerce-order-payment-expiry`, `ecommerce-cod-acceptance-expiry`, `ecommerce-booking-expiry`, `ecommerce-promotion-maintenance` | maintenance | every 60s |
| `ecommerce-booking-reminder` | maintenance | every 5 min |
| `digital-metals-reservation-expiry`, `digital-metals-outbox-dispatch` | maintenance | every 60s |

`docs/OPERATIONS.md` lists some older schedules; trust `repeatable-jobs.js`. Long scans use Redis cursors and leases (`src/lib/maintenance-scan-cursor.js`). Workers publish heartbeats (`src/lib/worker-heartbeat.js`) that the production readiness check requires.

---

## 14. Testing, quality gates, scripts, deployment

### Tests

- Framework: the built-in `node:test` runner with `supertest`. The database is a **`mongodb-memory-server` replica set** (`tests/helpers/db.js`). `tests/global-test-db-serial.js` serializes database access, so tests run with `--test-concurrency=1`.
- There are about 400 test files under `tests/`, named by domain (`phonepe-reconcile.test.js`, `ecommerce-branch-authorization.matrix.test.js`, `*.unit.test.js`).
- Run everything: `npm test`. This is slow; it takes a long time.
- Run one file:

  ```bash
  NODE_ENV=test node --import ./tests/global-test-db-serial.js --test \
    --test-concurrency=1 --test-force-exit tests/auth-security.test.js
  ```

- Grouped suites exist in `package.json`: `test:audit:*`, `test:phase*`, `test:review-a`, `test:hardening`.

### `npm run check` (run before every push)

1. `scripts/check-syntax.js`.
2. `scripts/check-route-coverage.js` compares every route against **`docs/contract-routes.lock`** (544 routes) and verifies that admin/staff routes declare permissions.
3. `scripts/audit-outbox-transaction-session.js` (golden rule 5).
4. ESLint over `src`, `tests`, `scripts`, and `api`.

### Scripts (`scripts/`, about 175 files)

| Kind | Examples | Notes |
|---|---|---|
| Jeweller seeds | `seed-nakshatra-jewellers.js`, `seed-happy-gold.js` (~40 files) | Header comment lists tenant code and login. Connect, upsert tenant/branch/users/plans, optionally copy integrations from `EVOLUXE`, then disconnect. Wired as `npm run seed:<name>`. |
| Patches | `patch-happy-gold-weight-plan.js`, `patch-demo-ecommerce-stock.js` | Idempotent production data fixes. Run with `node --env-file=.env`. |
| Migrations / backfills | `migrate-financial-invariants.js`, `backfill-ecommerce-scheme-ledger-debits.js`, `sync-indexes.js` | Prefer the `--dry-run` flag first. |
| Imports | `import-wavoo-ecommerce.js`, `import-wavoo-scheme-customers.js` | Customer onboarding intake. |
| Ops | `ops-inspect.js`, `verify-phonepe-oauth.js`, `diagnose-ecommerce-payment-capability.js` | Production inspection. |

When copying integrations between tenants, **don't leave sandbox PhonePe credentials on a live tenant**; production boot will fail.

### Indexes

The application never syncs indexes in production (`autoIndex: false`). Use `npm run db:sync-indexes:dry-run`, then `npm run db:sync-indexes`. Dropping an index needs explicit confirmation flags. Financial unique indexes must be migrated (`scripts/migrate-financial-invariants.js`), or a production connection refuses to start.

### Deployment

- **API**: Vercel (`vercel.json`, `api/index.js`). It is stateless: no dispatcher, sockets, or workers.
- **Workers**: Render (`render.yaml`, `npm run worker`). A daily Render cron re-registers schedulers (`npm run scheduler`).
- **Redis**: Upstash or another managed Redis (`REDIS_REQUIRED=true`). **MongoDB**: an Atlas replica set.
- **Vercel cron fallback**: `api/cron/queue-tick.js` (Bearer `CRON_SECRET`). `CRON_SECRET` is **not** part of the Zod env schema, so you must set it manually.
- **Production env is fail-closed** (`src/config/env.js`). Boot is refused when:
  - JWT or encryption secrets are placeholders;
  - `PROVIDER_MODE` is not `live`, or `PHONEPE_ENV` is not `PRODUCTION`;
  - `OTP_PROVIDER` is `mock`;
  - CORS or URLs point at localhost;
  - S3 or the malware scanner is missing;
  - `REDIS_REQUIRED` is false, or rate limits are off.
- **Runbooks**: `docs/DEPLOY_VERCEL_AND_WORKERS.md`, `docs/OPERATIONS.md`, `docs/OPERATIONS_OBSERVABILITY.md`, `docs/PRODUCTION_HARDENING.md`.

### Git conventions

Branches seen: `main`, `ecommerce`, `chore/production-hardening-phase-0` (`origin/HEAD`), `remediation/phase-*`. Commit messages are imperative sentences describing the user-facing outcome ("Start a fresh PhonePe order after a hosted checkout goes stale…"), with occasional `fix(scope):` prefixes for small fixes.

---

## 15. Known doc-vs-code mismatches and sharp edges

| Topic | Docs say | Code does |
|---|---|---|
| Flexible `ONE_FREE_INSTALLMENT` | Equals one snapshotted cycle cap (`LOCKED_BUSINESS_DECISIONS.md` #3) | Returns 0 for flexible schemes (`src/lib/scheme-benefit.js`). **Needs a product decision.** |
| Scheme ledger debit for online shop spend | "Only at branch" (`SCHEME_SHOP_REDEMPTION_EDGE_CASES.md`) | Posted at `DELIVERED` with `source: ONLINE_SHOP` |
| Digital-metal merchant order IDs | `DM-BUY-…` (`DIGITAL_METALS_API_CONTRACT.md`) | `dmpay_`, `dmrpay_`, `dmref_`, `dmrref_` |
| Scheduler times | `OPERATIONS.md` lists older times | `repeatable-jobs.js` |
| Demo session enforcement | `Session` schema comment says "NOT YET ENFORCED" | Enforced in auth middleware and refresh |
| Digital-metal buy order initial status | Enum default `QUOTE_ACCEPTED` | Created as `PAYMENT_PENDING` |
| Digital-metal sell "EXECUTED" | Enum value exists | Execution sets `PAYABLE_OPEN` |

Other sharp edges:

- **Unit mix-up:** schemes use **mg**, digital metals and gold leasing use **µg**, and all money is **paise**. Check units on every field you touch.
- **Two "permissions" worlds:** customers have no permission list; their access is controlled by subject type, platform capabilities, and service-level checks.
- **Idempotency header formats** differ: the middleware accepts 8–128 characters, but some Zod validators require a UUID. Follow the route's validator.
- **Vercel has no workers.** If something "works locally but not in prod", check whether it depends on the dispatcher, Socket.IO, or a worker.
- **Webhook order is not guaranteed.** A failure can arrive after a success; terminal-failure handlers must skip records that already succeeded.
- **Stock:** quotes reserve stock and carts don't; COD accept consumes stock early.
- **Tests are slow and serial.** Run the relevant files, not the whole suite, while iterating.

---

## 16. Playbook: fixing a bug

1. **Reproduce through the API**, not the UI. Get the failing request: method, path, headers (`X-Idempotency-Key`, `X-Checkout-Channel`, `x-acting-branch-id`), body, and the `traceId` from the error envelope. Search logs by `traceId`.
2. **Find the code path**: route file, then controller, then service, then the `lib` helper. `rg "router.post\(\"/the/path"` is usually the fastest entry point. Error codes are greppable: `rg "SCHEME_FUNDS_USED_ONLINE" src`.
3. **Classify the bug**:
   - *Permission/scope*: `src/constants/permissions.js`, `tenantScope`, the branch filters in the service.
   - *State transition*: the status enum in `enums.js` plus the transition helper (`ecommerce-order-transitions.js`, `redemption.service.js`, the digital-metals services).
   - *Money/rounding*: `src/lib/money.js`, pricing libs, and Decimal rounding modes.
   - *Payment stuck or doubled*: the `Payment` or attempt record, `WebhookEvent` rows, reconcile fields (`reconcileAttempts`, `requiresReview`), and the `gatewayAccountKey`.
   - *Background job didn't run*: worker heartbeat, queue health (`npm run ops:inspect`), `/health/ready`, Redis connectivity, and whether the code relies on the dispatcher, which doesn't run on Vercel.
4. **Write a failing test first** in the closest `tests/*.test.js` (copy its setup and fixtures from `tests/helpers/`).
5. **Fix while keeping the golden rules** (section 6): integers, append-only ledgers, transactions, no I/O inside transactions, outbox with `session`, idempotency.
6. **Data repair:** if production data is already wrong, write an idempotent `scripts/patch-*.js` with a dry-run mode. Never edit ledger or journal rows; post reversals.
7. Run the targeted tests plus `npm run check`.
8. Write the commit message as the user-visible outcome.

---

## 17. Playbook: adding a feature

Checklist for a new endpoint or module:

1. **Decide where it lives.** Admin (`admin-*.routes.js`), staff (`staff.routes.js`), customer (`app.routes.js`), public, or platform. Use the existing module's route file when one fits.
2. **Permissions.** Add a constant in `src/constants/permissions.js` if needed, and add it to the right roles in `ROLE_PERMISSIONS`. If agents should get it, wire it through `AGENT_CAPABILITY_GRANTS`. Mirror it in the admin portal's access UI.
3. **Gates.** Plan feature (`plan-features.js` + `feature-entitlements.js`), tenant operations toggle, platform capability, or a module middleware (like `gold-lease.middleware.js`).
4. **Validator.** Add Zod schemas in `src/validators/<domain>.validators.js` and reuse `common.validators.js` primitives (`paise`, `mobile`, `idParam`, `cursorQuery`).
5. **Route.** `validate(...)`, then `idempotent` for any money or state mutation, then `asyncHandler(controller.fn)`.
6. **Controller.** A thin function that calls the service and returns `sendSuccess` or `sendList`.
7. **Service.** Put business rules here and take `tenantId`/`branchId` from `req.scope`. Use `withTransaction` for multi-document writes and do provider I/O after the commit. Write an `AuditEvent` for admin mutations and call staff alerts after the commit if ops should know.
8. **Model.** Add the Mongoose schema with `baseOptions`, `tenantField`, integer money fields, `immutablePlugin` for ledgers, and explicit indexes. Export it from `src/models/index.js`. **Register it in `src/lib/demo-clone-registry.js`.** Roll out indexes with `db:sync-indexes`.
9. **Background work.** Add an outbox topic and processor, or a repeatable job (`repeatable-jobs.js` plus a handler in `processors.js`). Make handlers idempotent and lease-based.
10. **Contract.** Add the route to `docs/contract-routes.lock` (otherwise `check-route-coverage` fails), and update the relevant `docs/API_CONTRACT_*.md` or `FLUTTER_*.md` for app teams.
11. **Tests.** Cover the happy path, permission denial, branch scoping, idempotent replay, and concurrency where money is involved.
12. **Seeds.** If demo tenants need the feature, update `scripts/seed-demo.js` or the relevant jeweller seed.
13. Run `npm run check` and the targeted tests.

---

## 18. Where to read next

Recommended order for your first week:

1. `README.md`, then `docs/LOCKED_BUSINESS_DECISIONS.md`.
2. `src/routes/index.js`, `src/app.js`, `src/middlewares/auth.middleware.js`, `src/constants/permissions.js`, `src/constants/enums.js`.
3. `src/models/scheme.models.js`, `src/models/payment.models.js`, then `src/services/scheme.service.js` (enrol) and `src/services/payment.service.js` (`recordPayment`).
4. `src/workers/processors.js` (`processWebhook`), then `src/services/finalize-gateway-success.service.js`.
5. `src/schedulers/repeatable-jobs.js` and `src/queues/dispatcher.js`.
6. The module spec for whatever you are assigned: `ECOMMERCE_API_CONTRACT.md`, `DIGITAL_METALS_SPEC.md`, `SIDEKICK_AGENT.md`, and so on.
7. Client-facing contracts: `docs/API_CONTRACT_*.md` and `docs/FLUTTER_*.md`.
8. Operations: `docs/OPERATIONS_OBSERVABILITY.md`, `docs/DEPLOY_VERCEL_AND_WORKERS.md`.
