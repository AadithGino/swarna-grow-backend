# SwarnaGrow Backend — Complete Module-by-Module Engineering Handbook

> **Audience:** New and existing backend engineers picking up bug fixes and next feature development on `swarnagrow-backend`.
> **Source of truth:** Derived directly from `src/`, `api/`, `scripts/`, and `tests/` (Node.js 22+ ESM, Express 5, Mongoose 8, MongoDB Replica Set, Redis + BullMQ). When any older spec in `docs/` disagrees with the code, **the code wins**.
> **Companion doc:** See `docs/BACKEND_ONBOARDING_GUIDE.md` for a quick narrative overview. This handbook goes deep into **every single module** (a26 modules total) with exact files, routes, models, state machines, invariants, bug hotspots, extension points, and test commands.

---

## Table of Contents

- [0. Architecture, Golden Rules & Local Setup](#0-architecture-golden-rules--local-setup)
- [Module 1: Identity, Auth, Sessions & RBAC](#module-1-identity-auth-sessions--rbac)
- [Module 2: Tenants, Branches, Staff, Subscriptions & Platform Manager](#module-2-tenants-branches-staff-subscriptions--platform-manager)
- [Module 3: Merchant Self-Signup & Onboarding](#module-3-merchant-self-signup--onboarding)
- [Module 4: Demo Builder & Landing Demo Auto-Provisioning](#module-4-demo-builder--landing-demo-auto-provisioning)
- [Module 5: Customers, KYC, Profiles, Addresses & Typo-Tolerant Search](#module-5-customers-kyc-profiles-addresses--typo-tolerant-search)
- [Module 6: Scheme Plans & Scheme Enrolment](#module-6-scheme-plans--scheme-enrolment)
- [Module 7: Scheme Payments, Ledgers, Passbooks & Receipts](#module-7-scheme-payments-ledgers-passbooks--receipts)
- [Module 8: Scheme Maintenance, Maturity, Defaults, Flexible Locks & Reminders](#module-8-scheme-maintenance-maturity-defaults-flexible-locks--reminders)
- [Module 9: Scheme Redemption, Premature Closure & Counter Trades](#module-9-scheme-redemption-premature-closure--counter-trades)
- [Module 10: Cash Custody, Agent Handovers & Adjustments](#module-10-cash-custody-agent-handovers--adjustments)
- [Module 11: PhonePe Gateway, Webhooks, Reconciliation, Refunds & Gateway Settlement](#module-11-phonepe-gateway-webhooks-reconciliation-refunds--gateway-settlement)
- [Module 12: Ecommerce — Catalogue, Pricing, Inventory & Stock Reservations](#module-12-ecommerce--catalogue-pricing-inventory--stock-reservations)
- [Module 13: Ecommerce — Cart, Quotes, Checkout, Orders, Fulfilment, Returns & Cancellations](#module-13-ecommerce--cart-quotes-checkout-orders-fulfilment-returns--cancellations)
- [Module 14: Ecommerce — Scheme Shop Redemption](#module-14-ecommerce--scheme-shop-redemption)
- [Module 15: Ecommerce — Advance Bookings & Policies](#module-15-ecommerce--advance-bookings--policies)
- [Module 16: Ecommerce — COD, Courier Remittance, Assisted Orders, Banners & Promotions](#module-16-ecommerce--cod-courier-remittance-assisted-orders-banners--promotions)
- [Module 17: Digital Metals — Entitlement, Rates, Wallets, Ledger & Buy Flow](#module-17-digital-metals--entitlement-rates-wallets-ledger--buy-flow)
- [Module 18: Digital Metals — Sell Flow, Payouts, Physical Redemption, Hedge Book & Operations](#module-18-digital-metals--sell-flow-payouts-physical-redemption-hedge-book--operations)
- [Module 19: Gold Leasing](#module-19-gold-leasing)
- [Module 20: Gold Rates, AKGSMA Auto-Rates, Nebula City Rates & Aira Gold Board / Sell Quotes](#module-20-gold-rates-akgsma-auto-rates-nebula-city-rates--aira-gold-board--sell-quotes)
- [Module 21: AI Assistant ("Sidekick")](#module-21-ai-assistant-sidekick)
- [Module 22: Analytics, Dashboards, Reports & Async Exports](#module-22-analytics-dashboards-reports--async-exports)
- [Module 23: Branded PDF Document Engine](#module-23-branded-pdf-document-engine)
- [Module 24: Notifications, FCM Push Broadcasts, Realtime Sockets & Staff Bell Alerts](#module-24-notifications-fcm-push-broadcasts-realtime-sockets--staff-bell-alerts)
- [Module 25: Supporting Modules (Uploads, Grievances, Data Backups, Legal Pages, Branding, Usage Reports)](#module-25-supporting-modules-uploads-grievances-data-backups-legal-pages-branding-usage-reports)
- [Module 26: Background Infrastructure (Queues, Workers, Schedulers, Outbox & Change-Stream Triggers)](#module-26-background-infrastructure-queues-workers-schedulers-outbox--change-stream-triggers)
- [Appendix A: Complete Model Directory](#appendix-a-complete-model-directory)
- [Appendix B: Bug-Fix & Feature-Development Playbooks](#appendix-b-bug-fix--feature-development-playbooks)
- [Appendix C: Known Doc-vs-Code Mismatches & Sharp Edges](#appendix-c-known-doc-vs-code-mismatches--sharp-edges)

---

## 0. Architecture, Golden Rules & Local Setup

### 0.1 Runtime Topology

| Process | Entrypoint | Responsibilities | Deployment |
|---|---|---|---|
| **Long-lived API** | `src/server.js` | Express app + Outbox dispatcher (2s poll + Mongo change-stream wake-ups) + Socket.IO (`/realtime`, `/staff`) | Local dev / VM |
| **Serverless API** | `api/index.js` | Express HTTP only (**no dispatcher, no Socket.IO, no BullMQ workers**) | Vercel |
| **Worker** | `src/workers/index.js` | BullMQ consumers for all 8 queues (`src/workers/processors.js`) + worker heartbeats | Render |
| **Scheduler** | `src/schedulers/index.js` | Registers all repeatable BullMQ jobs (`src/schedulers/repeatable-jobs.js`), then exits | Render Cron |
| **Vercel Cron Fallback** | `api/cron/queue-tick.js` | Runs one outbox dispatch cycle + lease reclaim inline; requires `Bearer $CRON_SECRET` | Vercel Cron |

### 0.2 HTTP Request Pipeline (`src/app.js` + `src/routes/index.js`)

1. `Cache-Control: no-store`, `traceMiddleware` (`X-Trace-Id`), `pino-http`, `helmet`, CORS (open only for `/api/v1/public/aira`), `compression`.
2. Health endpoints: `GET /health` (liveness), `GET /health/ready` (DB, Redis, workers, queues).
3. Raw body routes **before** `express.json`:
   - `POST /api/v1/webhooks/*` (`express.raw`, `req.rawBody` captured for signature verification).
   - `PUT /mock-storage/*` (dev mock S3).
   - `PUT /api/v1/(app|staff|platform/demo|admin(?:/(?:ecommerce|push))?)/uploads/:id/content` (5 MB raw proxy to S3 so browsers avoid bucket CORS).
4. `express.json({ limit: "1mb" })`, `express.urlencoded({ limit: "64kb" })`.
5. `apiRouter` mounted at `env.API_PREFIX` (`/api/v1`):
   - `/public` → `public.routes.js`
   - `/auth` → `auth.routes.js`
   - `/platform` → `platform.routes.js`
   - `/app/auth` → `app-auth.routes.js`
   - `/admin/customers` → `authenticate` + `requireSubject("TENANT_USER")` + `tenantScope` + `admin-customers.routes.js`
   - `/admin` → `authenticate` + `requireSubject("TENANT_USER")` + `tenantScope` + 8 admin routers (`admin-config`, `admin-schemes`, `admin-operations`, `admin-analytics`, `admin-ecommerce`, `admin-digital-metals`, `admin-gold-lease`, `admin-aira`)
   - `/admin/assistant` → `authenticate` + `requireSubject("TENANT_USER")` + `tenantScope` + `assistant.routes.js`
   - `/staff` → `authenticate` + `requireSubject("TENANT_USER")` + `tenantScope` + `requirePlatformCapability("staffAppEnabled")` + `applyAgentCapabilities` + `staff.routes.js`
   - `/app` → `authenticate` + `requireSubject("CUSTOMER")` + `tenantScope` + `requirePlatformCapability("customerAppEnabled")` + `app.routes.js`
6. `notFoundHandler` → `errorHandler` (`src/middlewares/error.middleware.js`).

### 0.3 Response & Error Envelopes

- **Success** (`src/lib/response.js`): `{ success: true, data, meta }` (`sendSuccess`, `sendList`).
- **Error** (`src/lib/app-error.js`): `{ success: false, error: { code, message, details?, traceId } }`.
- Error constructors: `errors.validation` (400), `errors.unauthenticated` (401), `errors.forbidden` (403), `errors.notFound` (404), `errors.conflict` (409), `errors.business` (422), `errors.dependency` (503). Unhandled 500s are logged and persisted to `ErrorLog`.

### 0.4 The 11 Golden Financial & Engineering Rules

1. **Integers only:** Money = integer **paise** (`100 paise = ₹1`). Scheme gold weight = integer **mg** (`1000 mg = 1 g`). Digital metals & gold lease weight = integer **µg** (`1,000,000 µg = 1 g`). Never store floats; use `decimal.js` + `src/lib/money.js` for intermediate math.
2. **Append-only ledgers:** `LedgerEntry`, `DigitalMetalJournal`, `CashAdjustment`, `AuditEvent`, `DemoEvent`, `GoldRate`, `EcommerceGoldRate` use `immutablePlugin`. Never update/delete; post `REVERSAL` or compensating entries.
3. **Transactions for multi-doc financial writes:** Use `withTransaction` (`src/lib/transaction.js` — snapshot read concern, majority write concern). Requires MongoDB replica set.
4. **Zero external I/O inside transactions:** Never call PhonePe, FCM, S3, OTP, or SMTP inside `withTransaction`. Reserve/persist state inside the transaction, call the external API after commit, then record the outcome.
5. **Outbox calls MUST pass `session`:** Enforced in CI by `npm run audit:outbox-session` (`scripts/audit-outbox-transaction-session.js`).
6. **Idempotency on all money/state mutations:** Either `idempotent` middleware (`X-Idempotency-Key`) or a domain idempotency key stored on the record.
7. **Single source of truth for online payments:** Initiation creates a `PENDING` `Payment` or attempt; only verified success (webhook, reconcile, or poll) transitions that same record and posts ledger entries.
8. **Gateway credential affinity:** Once a payment is stamped with `gatewayAccountKey` (`MAIN` or `branch:<branchId>:<accountId>`), all status checks and refunds must use that exact account's credentials.
9. **Strict tenant & branch isolation:** Always scope queries with `req.scope.tenantId` (and `req.scope.branchId` for branch-scoped roles). Never trust client-supplied `tenantId`/`branchId` for authorization.
10. **Never trust client-computed totals:** Always recompute prices, taxes, gold weights, and discounts server-side from snapshots and current rates.
11. **Keep contracts & registries in sync:** Every new route must be added to `docs/contract-routes.lock` (`scripts/check-route-coverage.js`). Every new Mongoose model must be registered in `src/lib/demo-clone-registry.js`.

### 0.5 Local Quickstart & Quality Gates

```bash
npm install
cp .env.example .env          # set MONGODB_URI (replicaSet=rs0), REDIS_URL, PORT
npm run seed                  # platform super-admin + baseline plans
npm run seed:demo             # rich demo tenant
npm run dev                   # API (watch) + BullMQ worker in one process

# Mandatory pre-push gate:
npm run check                 # syntax + route coverage + outbox session audit + eslint

# Run a single test file (in-memory Mongo replica set):
NODE_ENV=test node --import ./tests/global-test-db-serial.js --test \
  --test-concurrency=1 --test-force-exit tests/<file>.test.js
```

---

## Module 1: Identity, Auth, Sessions & RBAC

### Purpose & Domain
Handles authentication, JWT + rotating refresh sessions, password lifecycles, OTP login/signup, device revocation, tenant/branch scoping, and role-based access control (RBAC) across three subject types: `PLATFORM_USER`, `TENANT_USER`, and `CUSTOMER`.

### Key Files
- **Routes:** `src/routes/auth.routes.js` (`/auth/*`), `src/routes/app-auth.routes.js` (`/app/auth/*`), `src/routes/public.routes.js` (`/public/auth/*`), `src/routes/platform.routes.js` (`/platform/auth/*`)
- **Controller:** `src/controllers/auth.controller.js`
- **Services:** `src/services/auth.service.js`, `src/services/token.service.js`
- **Middlewares:** `src/middlewares/auth.middleware.js`, `src/middlewares/security.middleware.js`, `src/middlewares/platform-capability.middleware.js`
- **Constants & Libs:** `src/constants/permissions.js`, `src/lib/otp-redis-store.js`, `src/lib/playstore-review-otp.js`, `src/lib/crypto.js`
- **Integrations:** `src/integrations/otp.provider.js`, `src/integrations/message-central.client.js`, `src/integrations/msg91.client.js`
- **Models:** `User`, `Session`, `PasswordResetToken` (`src/models/identity.models.js`), `Customer` (`src/models/customer.model.js`)

### Roles, Scopes & Permissions (`src/constants/permissions.js`)
- `TENANT_OWNER` (scope `TENANT`): `["*"]` (includes owner-only grants like `ecommerce.booking.fee.waive`, and allowed to send `x-acting-branch-id`).
- `TENANT_ADMIN` (scope `TENANT`): all permissions except `OWNER_GRANTED_PERMISSIONS`.
- `BRANCH_MANAGER` (scope `BRANCH`): all except tenant-level config/write permissions (`settings.write`, `branch.write`, `customer.block`, `ecommerce.write`, `ecommerce.booking.policy.publish`, `digital-metals.settings.write`, `digital-metals.rates.write`, `digital-metals.procurement.write`, `digital-metals.adjustment.write`, `digital-metals.payout.approve`, `gold-lease.settings.write`).
- `BRANCH_STAFF` (scope `BRANCH`): customer read/write/password, plan read, scheme read/write, payment read/record, cash read/handover, grievance read/reply.
- `COLLECTION_AGENT` (scope `BRANCH`): base list (`customer.read`, `scheme.read`, `payment.read`, `payment.record`, `cash.read`, `cash.handover`, `gold-rate.read`). **Important:** `authenticate` strips extra permissions from collection agents; only `/staff` runs `applyAgentCapabilities`, which dynamically grants `customer.write`/`customer.kyc` (`agentCanRegisterCustomers`) and `plan.read`/`scheme.write` (`agentCanEnrolSchemes`).

### Core Flows & Invariants
- **Access & Refresh Tokens:** Access JWT carries `{ typ, tid, bid, rol, per, did, sv, sid }`. TTL: 30m web, 60m mobile. Refresh tokens last 365 days and rotate on every refresh inside a `familyId`. Reusing a consumed refresh token past the 30s grace window revokes the entire `familyId` (`TOKEN_REUSE_DETECTED`).
- **`authenticate` checks (in order):** valid JWT → live non-revoked `Session` → active user/customer → `securityVersion === jwt.sv` → active tenant (`ACTIVE` or `PENDING_SETUP`) → active subscription (demo tenants exempt) → demo session guard.
- **Password change/reset** bumps `securityVersion` to immediately invalidate all existing access tokens.
- **Multi-tenant staff mobile collision:** If a mobile exists in multiple tenants and `tenantCode` is omitted on `POST /auth/login`, returns `409 TENANT_SELECTION_REQUIRED` with candidate tenants.
- **Customer OTP:** Rate-limited (5 / 15m per IP+mobile). Provider fallback order: tenant Message Central → platform Message Central (merchant signup only) → MSG91 → mock. Stored in Redis (`otp-redis-store.js`, required in prod). `LOGIN` auto-flips to `SIGNUP` when self-registration is enabled and creates the customer on verify (`ensureCustomerAfterOtp`). Play Store review OTP (`123456`) works only when `operations.playStoreReviewOtpEnabled` is true and tenant is not yet live.

### Bug Hotspots & Extension Tips
- **Gotcha:** Agent capability permissions only apply on `/staff/*`, never `/admin/*`.
- **Adding a permission:** Add to `Permission` in `src/constants/permissions.js`, wire into `ROLE_PERMISSIONS` (and `AGENT_CAPABILITY_GRANTS` if agents need it), and guard the route with `guarded(Permission.X, ...)`.
- **Tests:** `tests/auth-security.test.js`, `tests/security-version.test.js`, `tests/authorization.test.js`, `tests/otp-*.test.js`, `tests/playstore-review-otp.test.js`.

---

## Module 2: Tenants, Branches, Staff, Subscriptions & Platform Manager

### Purpose & Domain
Multi-tenant lifecycle management: onboarding jewellers (`Tenant`), managing showrooms (`Branch`), staff accounts (`User`), subscription tiers/entitlements/limits (`SubscriptionPlan`, `Invoice`), platform feature flags, encrypted per-tenant/per-branch integration secrets, and super-admin platform observability.

### Key Files
- **Routes:** `src/routes/platform.routes.js` (`/platform/*`), `src/routes/admin-config.routes.js` (`/admin/settings/*`, `/admin/branches*`, `/admin/staff*`, `/admin/subscription*`)
- **Controllers:** `src/controllers/platform.controller.js`, `src/controllers/operations.controller.js`
- **Services:** `src/services/platform.service.js`, `src/services/tenant.service.js`, `src/services/platform-branch-gateway.service.js`, `src/services/sequence.service.js`, `src/services/audit.service.js`
- **Constants & Libs:** `src/constants/plan-features.js`, `src/constants/platform-feature-flags.js`, `src/lib/feature-entitlements.js`, `src/lib/tenant-limits.js`, `src/lib/production-boot-checks.js`, `src/lib/platform-audit.js`
- **Models:** `Tenant`, `Branch`, `User` (`src/models/identity.models.js`), `SubscriptionPlan`, `Invoice` (`src/models/platform.models.js`), `AuditEvent`, `ErrorLog` (`src/models/governance.models.js`), `Counter` (`src/models/counter.model.js`)

### Core Flows & Invariants
- **Tenant Lifecycle:** `PENDING_SETUP` → `ACTIVE` (go-live) → `SUSPENDED` / `CANCELLED`. Go-live requires verified PhonePe credentials and at least one active branch, and automatically clears `playStoreReviewOtpEnabled`.
- **Production boot guard (`production-boot-checks.js`):** Production server refuses to boot if any live (`ACTIVE`) tenant still has sandbox PhonePe credentials.
- **Entitlements & Limits:** Effective feature flags = `DEFAULT_PLAN_FEATURES[tier]` merged with plan features + tenant subscription overrides (`feature-entitlements.js`). Tenant limits (`activeCustomers`, `branches`, `staff`, `schemePlans`) are enforced in `tenant-limits.js`.
- **Platform Feature Flags (kill switches):** `customerSelfEnrol`, `flexibleScheme`, `passbookImageOnPayment`, `onlinePayments`, `staffAppEnabled`, `customerAppEnabled`.
- **Encrypted Secrets:** `tenant.integrationSecrets` (`select: false` in Mongoose) stores PhonePe MAIN, `phonepeBranchAccounts[]`, FCM service account, and Message Central credentials encrypted with AES-256-GCM using `INTEGRATION_ENCRYPTION_KEY`. Active branch payment accounts are **paused or retired, never deleted**.
- **Platform Observability:** `/platform/dashboard/*`, `/platform/audit-logs`, `/platform/webhook-failures*` (with retry), `/platform/error-logs`, `/platform/reports/*`.

### Bug Hotspots & Extension Tips
- **Gotcha:** `INTEGRATION_ENCRYPTION_KEY` must be identical across API and worker processes, or workers cannot decrypt PhonePe/FCM credentials.
- **Gotcha:** `Tenant.mobile` has a partial unique index for live tenants; demo tenants without mobile must respect this index.
- **Tests:** `tests/platform-*.test.js`, `tests/authorization.test.js`.

---

## Module 3: Merchant Self-Signup & Onboarding

### Purpose & Domain
Public self-serve flow allowing a prospective jeweller to verify their mobile via OTP, choose a `SubscriptionPlan`, pay the subscription fee online via PhonePe, and automatically provision a `Tenant`, `MAIN` branch, and `TENANT_OWNER` user (`mustSetPassword: true`).

### Key Files
- **Routes:** `src/routes/public.routes.js` (`/public/signup/*`)
- **Middleware:** `src/middlewares/signup-auth.middleware.js`
- **Service:** `src/services/signup.service.js`
- **Model:** `Signup` (`src/models/identity.models.js`)

### Core Flow
1. `POST /public/signup/start` → requests OTP (uses platform Message Central credentials).
2. `POST /public/signup/verify-otp` → issues a scoped signup token (`signup-auth.middleware.js`).
3. Plan selection → PhonePe payment initiation → status polling.
4. On payment confirmation → transactionally provisions `Tenant` (`PENDING_SETUP`), `Branch` (`MAIN`), `User` (`TENANT_OWNER`, `mustSetPassword: true`), and initial `Invoice`.

---

## Module 4: Demo Builder & Landing Demo Auto-Provisioning

### Purpose & Domain
Creates realistic, isolated sandbox jeweller tenants (`isDemo: true`) from snapshotted templates so sales prospects can explore the full admin, staff, and customer apps safely.

### Key Files
- **Routes:** `src/routes/platform.routes.js` (`/platform/demo/*`, `/platform/landing-demo-requests*`), `src/routes/public.routes.js` (`/public/demo/:publicId/session`, `/public/landing-demo-requests`)
- **Controllers:** `src/controllers/demo.controller.js`, `src/controllers/landing-demo-request.controller.js`
- **Services:** `src/services/demo-template.service.js`, `src/services/demo-provision.service.js`, `src/services/demo-instance.service.js`, `src/services/landing-demo-request.service.js`, `src/services/landing-demo-auto-provision.service.js`
- **Libs:** `src/lib/demo-clone-registry.js`, `src/lib/demo-session-guard.js`
- **Models:** `src/models/demo.models.js` (`DemoTemplate`, `DemoTemplateVersion`, `DemoTemplateChunk`, `DemoInstance`, `DemoEvent`, `LandingDemoRequest`)

### Core Flows & Invariants
- **Templates:** Snapshot a source tenant into versioned chunks.
- **Provisioning:** Clones a template version into a new `Tenant` (`isDemo: true`). Every model in `src/models/` must be classified in `src/lib/demo-clone-registry.js` as `COPY`, `REBUILD`, `SYNTHETIC`, or `EXCLUDE` (verified by `scripts/check-demo-clone-registry-coverage.mjs`).
- **Demo Sessions:** `POST /public/demo/:publicId/session` exchanges the public link secret for a customer/staff session carrying demo claims. `demo-session-guard.js` rejects sessions if the instance is disabled, expired, regenerated, or its link was rotated. Normal OTP login can **never** target a demo tenant.
- **Env Flags:** `DEMO_BUILDER_ENABLED`, `DEMO_PUBLIC_ENTRY_ENABLED`, `TENANT_DEMO_SIMULATION_ENABLED`.

---

## Module 5: Customers, KYC, Profiles, Addresses & Typo-Tolerant Search

### Purpose & Domain
Manages jeweller customers across admin, staff, and customer-app surfaces: registration, KYC document upload & verification, nominee details, delivery addresses, blocking/unblocking, customer statements, and typo-tolerant global search.

### Key Files
- **Routes:** `src/routes/admin-customers.routes.js` (`/admin/customers/*`), `src/routes/staff.routes.js`, `src/routes/app.routes.js`, `src/routes/admin-analytics.routes.js` (`/admin/search`)
- **Controllers:** `src/controllers/customer.controller.js`, `src/controllers/customer-app.controller.js`, `src/controllers/search.controller.js`
- **Services:** `src/services/customer.service.js`, `src/services/customer-app.service.js`, `src/services/search.service.js`
- **Libs:** `src/lib/kyc-policy.js`, `src/lib/fuzzy-search.js`, `src/lib/customer-app-dto.js`, `src/lib/customer-statement-pdf.js`
- **Model:** `Customer` (`src/models/customer.model.js`)

### Core Flows & Invariants
- **Uniqueness:** `tenantId + mobile` and `tenantId + customerNumber` are unique.
- **KYC Policy (`kyc-policy.js`):** When `operations.kycMandatory` (or legacy `settings.requireKycForEnrolment`) is true, KYC status must be `VERIFIED` before enrolment and/or redemption.
- **Typo-Tolerant Search (`fuzzy-search.js`, `docs/typo-tolerant-search.md`):** Maintains normalized phonetic/trigram `searchKeys` on `Customer` for Indian name spellings and mobile/passbook lookups. Legacy rows require `scripts/backfill-customer-search-keys.js`.
- **Account Deletion:** Customer self-deletion API documented in `docs/FLUTTER_ACCOUNT_DELETION_API.md`; blocks deletion if active financial obligations exist.
- **Tests:** `tests/global-search.test.js`, `tests/customer-app-cart-and-support.test.js`.

---

## Module 6: Scheme Plans & Scheme Enrolment

### Purpose & Domain
The core domain of SwarnaGrow: configurable gold savings plan templates (`SchemePlan`) and individual customer memberships (`Scheme`), supporting fixed, flexible, daily/weekly/monthly collection (Aira-style), and one-time upfront gold plans.

### Key Files
- **Routes:** `src/routes/admin-schemes.routes.js`, `src/routes/staff.routes.js`, `src/routes/app.routes.js`
- **Controllers:** `src/controllers/scheme.controller.js`, `src/controllers/customer-app.controller.js`
- **Services:** `src/services/plan.service.js`, `src/services/scheme.service.js`, `src/services/schedule.service.js`
- **Libs:** `src/lib/collection-schedule.js`, `src/lib/scheme-activation.js`, `src/lib/scheme-benefit.js`, `src/lib/tenant-enrolment-policy.js`, `src/lib/customer-scheme-detail-dto.js`
- **Models:** `SchemePlan`, `Scheme` (`src/models/scheme.models.js`), `EnrolmentOperation` (`src/models/enrolment-operation.model.js`)

### Plan Configuration Axes (`src/constants/enums.js`)
- `ValueBasis`: `CASH` | `GOLD_WEIGHT` (rupees converted to mg at day's 22K rate).
- `PaymentPattern`: `FIXED` (`installments[]`) | `FLEXIBLE` (`cycles[]` + `flexiblePhase`: `FLEXIBLE` → `CAPPED`).
- `AmountMode`: `JEWELLER_FIXED` | `JEWELLER_SLABS` | `CUSTOMER_CHOSEN`.
- `FirstInstallmentMode`: `COLLECT_NOW` (starts `PENDING_PAYMENT`) | `START_NEXT_CYCLE` (starts `ACTIVE`).
- `DueDateRule`: `FIXED_DAY_OF_MONTH` | `JOIN_ANNIVERSARY`.
- `PhaseMode` / `CapMode`: `SINGLE` | `FLEXIBLE_THEN_CAPPED`, `NONE` | `FLEXIBLE_PHASE_AVERAGE` (rounded up). `CarryForwardMode` is strictly `NONE`.
- `collectionRules`: `DAILY` / `WEEKLY` / `MONTHLY`, `PER_COLLECTION` / `TOTAL_TARGET`, maturity `ENROLMENT_ANNIVERSARY` / `FIRST_PAYMENT_ANNIVERSARY` / `CALENDAR_MONTH_END`.
- `oneTimeRules`: single upfront gold purchase; bonus `MONTHLY` or `AT_MATURITY`; basis `PRINCIPAL_PERCENT` / `FIXED_WEIGHT_MG` / `RUPEE_PAISE`.
- `BenefitType`: `MATURITY_GOLD_CREDIT`, `FIXED_BONUS_AMOUNT` (`FLAT` | `PERCENT_OF_PAID`), `ONE_FREE_INSTALLMENT`, `TEXT_ONLY`. Making-charge waivers live separately in `schemePurchaseRules.makingChargeWaiver`.

### Core Flows & Invariants
- **Plan Immutability:** `SchemePlan` moves `DRAFT` → `ACTIVE` → `INACTIVE`. Core financial rule groups cannot be mutated after activation.
- **Snapshot Rule:** `Scheme` freezes `planSnapshot` at enrolment. **Always read rules from `scheme.planSnapshot`, never from the live `SchemePlan`.**
- **Enrolment Flow (`createEnrolmentInSession`):** Checks plan active/window/`maxEnrolments`, customer active, KYC policy, one-active-scheme policy (`tenant-enrolment-policy.js`), branch availability, and amount bounds inside a transaction with `EnrolmentOperation` idempotency. Generates `ENR-<seq>`.
- **Customer Self-Enrol (`customerEnrolWithCheckout`):** Reuses an unpaid `PENDING_PAYMENT` scheme for the same plan+amount instead of duplicating; initiates PhonePe **after** DB commit.

### Bug Hotspots & Extension Tips
- **Known discrepancy:** `ONE_FREE_INSTALLMENT` returns `0` for flexible schemes in `src/lib/scheme-benefit.js`, whereas `LOCKED_BUSINESS_DECISIONS.md` #3 specifies one snapshotted cycle cap. Confirm with product before changing.
- **Tests:** `tests/enrolment-phase2.test.js`, `tests/customer-enrol-checkout-resume.test.js`, `tests/collection-schemes.test.js`, `tests/plan-enrolment-capacity-concurrency.test.js`.

---

## Module 7: Scheme Payments, Ledgers, Passbooks & Receipts

### Purpose & Domain
Records counter/agent manual payments (`CASH`, `CARD`, `UPI`, `BANK_TRANSFER`) and finalizes online PhonePe payments (`PaymentIntent` / `PaymentLink`), allocates funds to instalments or flexible cycles, posts immutable `LedgerEntry` rows, and generates branded PDF receipts.

### Key Files
- **Routes:** `src/routes/admin-schemes.routes.js`, `src/routes/staff.routes.js`, `src/routes/app.routes.js`, `src/routes/public.routes.js` (`/public/pay/:linkToken*`)
- **Controller:** `src/controllers/payment.controller.js`
- **Services:** `src/services/payment.service.js` (~2.8k lines — primary hotspot), `src/services/finalize-gateway-success.service.js`
- **Libs:** `src/lib/fixed-payment-reservation.js`, `src/lib/scheme-activation.js`, `src/lib/late-enrolment-payment-review.js`, `src/lib/payment-gold-dto.js`, `src/lib/scheme-payment-receipt-pdf.js`
- **Models:** `Payment`, `PaymentLink`, `PaymentIntent` (`src/models/payment.models.js`), `LedgerEntry` (`src/models/scheme.models.js`)

### Core Flows & Invariants
- **Manual Payment (`recordPayment`):** Validates gold-weight plans have today's 22K rate and rejects payments that round to `0 mg`. Blocked if an active fixed `PaymentLink` reservation exists (`fixed-payment-reservation.js`).
- **Ledger Sequencing:** `LedgerEntry` has a unique index on `(tenantId, schemeId, sequence)` and uses `immutablePlugin`. Entry types include `INSTALLMENT_PAYMENT`, `FREE_WINDOW_PAYMENT`, `REDEMPTION_DEBIT`, `REVERSAL`, `BONUS_CREDIT`.
- **First Payment Activation:** First allocated payment transitions `PENDING_PAYMENT` → `ACTIVE` (`scheme-activation.js`). If a gateway success arrives after `ENROLMENT_EXPIRED`, it routes to `late-enrolment-payment-review.js` and **never** silently reactivates.
- **Public Pay Links & QR Sessions:** Staff/admin can generate `PaymentLink`s (with optional QR sessions) payable without customer login at `/public/pay/:linkToken`.
- **Receipts:** `GET .../payments/:paymentId/receipt` streams a branded PDF via `renderSchemePaymentReceiptPdfBuffer`.
- **Tests:** `tests/payments*.test.js`, `tests/ledger-sequence-concurrency.test.js`, `tests/fixed-payment-*.test.js`, `tests/abandoned-checkout-retry.test.js`.

---

## Module 8: Scheme Maintenance, Maturity, Defaults, Flexible Locks & Reminders

### Purpose & Domain
Automated daily and hourly lifecycle transitions for schemes plus customer payment reminders, all running on IST (`Asia/Kolkata`) business dates.

### Key Files
- **Services:** `src/services/scheme-maintenance.service.js`, `src/services/one-time-gold-benefit.service.js`, `src/services/reminder-scheduler.service.js`, `src/services/reminder-message.service.js`
- **Schedulers:** `src/schedulers/repeatable-jobs.js`
- **Models:** `ReminderDailyQuota` (`src/models/reminder-daily-quota.model.js`), `Message` (`src/models/operations.models.js`)

### Daily & Hourly Jobs (IST)
| Job | Schedule | Effect |
|---|---|---|
| `maturity` | 00:05 daily | Transitions eligible schemes to `MATURED` (and credits one-time gold benefits) |
| `due-installments` | 00:08 daily | Marks fixed instalments `PENDING` → `DUE` |
| `overdue` | 00:10 daily | Marks past-grace fixed instalments → `OVERDUE` |
| `expire-flexible-capacity` | 00:15 daily | Marks unused flexible cycle capacity → `EXPIRED` |
| `defaulting` | 00:20 daily | Marks fixed schemes exceeding `maxAllowedDefaults` → `DEFAULTED` |
| `apply-flexible-locks` | 00:25 daily | Transitions flexible schemes into `LOCKED` / `CAPPED` phase |
| `payment-reminders` | hourly | Sends push reminders (09:00–20:00 IST window, per-customer daily quota, deduped on `Message`) |
| `expire-payments` | every 60s | Reconciles first, then expires stale `PaymentIntent`s and `PENDING_PAYMENT` enrolments (~168h grace) |

### Invariants (`docs/LOCKED_BUSINESS_DECISIONS.md`)
- Flexible capped allowances are optional maximums — they **never** create dues, overdue records, defaults, or due reminders.
- Paying all fixed instalments early does **not** mature the scheme early.
- Gold maturity benefits use the latest 22K rate effective on or before the maturity date.
- `EXTEND_FLEXIBLE_PHASE` is permanently rejected.
- **Tests:** `tests/scheme-lifecycle.test.js`, `tests/maturity-*.test.js`, `tests/flexible-*.test.js`.

---

## Module 9: Scheme Redemption, Premature Closure & Counter Trades

### Purpose & Domain
Settles matured or prematurely closed schemes via `CASH`, `GOLD_HANDOVER`, or `PURCHASE_ADJUSTMENT`, with approval workflows, handover OTP verification, and penalty/settlement calculations. Also covers assisted counter trades.

### Key Files
- **Routes:** `src/routes/admin-schemes.routes.js`, `src/routes/app.routes.js`
- **Controller:** `src/controllers/scheme.controller.js`
- **Services:** `src/services/redemption.service.js` (~1.9k lines), `src/services/redemption-period-summary.js`, `src/services/handover-code-notify.service.js`
- **Libs:** `src/lib/scheme-closure-penalty.js`, `src/lib/cash-settlement-basis.js`, `src/lib/counter-trade.js`, `src/lib/staff-handover-challenge.js`
- **Models:** `Redemption` (`src/models/operations.models.js`)

### Core Flows & Invariants
1. **Preview:** `GET .../settlement-preview` computes net payout, bonus, penalty, and blockers (not matured, active ecommerce hold `ECOMMERCE_SCHEME_HOLD_ACTIVE`, missing KYC, etc.).
2. **Request:** `POST .../redeem` or `.../close-premature` (or customer `POST /app/schemes/:id/redemption-request`) creates a `Redemption` (`REQUESTED` / `PENDING_APPROVAL` / `APPROVED`). Only **one open redemption** per scheme is permitted.
3. **Transition (`transitionRedemption`):** Approve, reject, or complete (`redemption.approve` / `redemption.write`). Completion posts `REDEMPTION_DEBIT` (and penalty) ledger entries and moves scheme to `REDEEMED` or `CLOSED_PREMATURE`.
4. **Gold Handover OTP:** Staff releases a handover OTP; customer fetches it via `GET /app/redemptions/:id/handover-otp` (and receives a realtime push via `customer-socket.js`).
5. **Penalties & Basis:** Premature closure penalty is `NONE` | `FLAT` | `PERCENT_OF_PAID`; benefit treatment is `FORFEIT` | `FULL`. Cash settlement for gold-weight plans uses `GOLD_VALUE` (default) or `PAID_AMOUNT`.
- **Tests:** `tests/redemption*.test.js`, `tests/closure-phase*.test.js`, `tests/counter-trades.test.js`.

---

## Module 10: Cash Custody, Agent Handovers & Adjustments

### Purpose & Domain
Tracks physical cash collected by counter staff and field collection agents from collection through branch handover, discrepancy resolution, and immutable cash adjustments.

### Key Files
- **Routes:** `src/routes/admin-operations.routes.js` (`/admin/cash/*`), `src/routes/staff.routes.js` (`/staff/cash/*`)
- **Controller:** `src/controllers/operations.controller.js`
- **Service:** `src/services/cash.service.js`
- **Models:** `CashStaffCustody`, `CashHandover`, `CashAdjustment` (`src/models/operations.models.js`)

### Core Flows & Invariants
1. Recording a `CASH` payment atomically increments the collector's `CashStaffCustody` balance.
2. Collector creates a `CashHandover` (`PENDING`) for `<= availableCustody`.
3. Branch manager/admin (`cash.handover.accept`) transitions it to `ACCEPTED`, `REJECTED`, or `DISCREPANCY` (which is then resolved). Collector may `CANCELLED` while still `PENDING`.
4. Shortfalls/overages write immutable `CashAdjustment` rows (`immutablePlugin`).
- **Tests:** `tests/cash*.test.js`.

---

## Module 11: PhonePe Gateway, Webhooks, Reconciliation, Refunds & Gateway Settlement

### Purpose & Domain
Unified PhonePe integration serving all 4 online payment surfaces (schemes, ecommerce, digital-metal buys, digital-metal redemption charges), plus per-branch merchant accounts, async webhook processing, polling/reconciliation safety nets, refunds, post-settlement refund cases, and daily bank-statement settlement reconciliation.

### Key Files
- **Routes:** `src/routes/webhook.routes.js` (`/webhooks/phonepe/:tenantId`, `/webhooks/phonepe`), `src/routes/admin-operations.routes.js` (`/admin/payments/:id/{poll-status,reconcile,refunds}`, `/admin/gateway/settlement-runs*`)
- **Controllers:** `src/controllers/webhook.controller.js`, `src/controllers/payment.controller.js`, `src/controllers/operations.controller.js`
- **Integrations:** `src/integrations/phonepe.provider.js` (per-tenant/credential cached SDK clients — never use PhonePe singleton)
- **Services:** `finalize-gateway-success.service.js`, `gateway-terminal-failure.service.js`, `phonepe-reconcile.service.js`, `phonepe-refund-reconcile.service.js`, `payment-poll-status.service.js`, `payment-refund-initiation.service.js`, `payment-expiry.service.js`, `gateway-settlement.service.js`, `gateway-settlement-resolution.service.js`, `phonepe-unsupported-callback.service.js`
- **Libs:** `src/lib/phonepe-gateway-account.js`, `src/lib/phonepe-customer-checkout-init.js`, `src/lib/phonepe-webhook-payload.js`, `src/lib/ios-payment-return-notice.js`
- **Models:** `WebhookEvent` (`governance.models.js`), `PaymentRefund`, `PostSettlementRefundCase` (`payment.models.js`), `SettlementRun`, `SettlementItem`, `SettlementMismatch` (`gateway-settlement.models.js`)

### Order & Refund ID Prefix Routing (Critical!)
| Surface | Merchant Order Prefix | Refund Prefix | Finalizer Service |
|---|---|---|---|
| Scheme flexible intent | `pmi_` | `pref_` | `finalize-gateway-success.service.js` |
| Scheme fixed / link / QR | `plk_` | `pref_` | `finalize-gateway-success.service.js` |
| Ecommerce order / booking | `epay_` | `epayref_` | `ecommerce-payment-finalize.service.js` |
| Digital-metal buy | `dmpay_` | `dmref_` | `digital-metals-buy-finalize.service.js` |
| Digital-metal redemption charge | `dmrpay_` | `dmrref_` | `digital-metals-redemption-charge-finalize.service.js` |

### Core Flows & Invariants
- **Checkout Channel (`X-Checkout-Channel`):** `sdk` (native token), `hosted` (web redirect URL), or `auto` (inferred from `X-Platform`). Hosted URLs expire for reuse after **2 minutes** (`PHONEPE_HOSTED_REOPEN_MAX_MS`) and force a fresh merchant order. SDK tokens are never reused for hosted. iOS hosted returns send a tap-to-return push (`ios-payment-return-notice.js`).
- **Webhook Pipeline:** Raw body verified against MAIN + all branch credentials → deduped in `WebhookEvent` → enqueued to `webhooks` queue (5 attempts) → `processWebhook` claims lease, normalizes payload, routes by prefix & event (`completed`, `attempt failed`, `terminal failed`, `refund`, `unknown`) → strips raw body on `COMPLETED`, or alerts on `DEAD_LETTER`.
- **Out-of-Order Safety:** Terminal failure webhooks are **ignored** if the local payment is already `SUCCESS`. Amount mismatches route to `AMOUNT_MISMATCH_PENDING_REVIEW`.
- **Reconciliation Safety Nets:** `phonepe-reconcile`, `ecommerce-payment-reconcile`, `digital-metals-payment-reconcile` run every 120s. `expire-payments` reconciles before expiring. `GET /admin/payments/needing-attention` aggregates exceptions.
- **Scheme Refunds:** Reserve refundable balance atomically via `$expr` inside a transaction (`PaymentRefund` = `PENDING`) → call PhonePe refund outside transaction → webhook/reconcile posts `REVERSAL` ledger entry. If scheme is already `MATURED`/`REDEEMED`/`CLOSED_PREMATURE`, opens a `PostSettlementRefundCase`.
- **Gateway Settlement:** Daily job `gateway-settlement` (00:35 IST) reconciles PhonePe bank statements per IST day & per gateway account into `SettlementRun`/`SettlementItem`/`SettlementMismatch`.
- **Tests:** `tests/phonepe-*.test.js`, `tests/webhook-*.test.js`, `tests/gateway-*.test.js`, `tests/post-settlement-*.test.js`, `tests/ios-payment-return-notice.test.js`.

---

## Module 12: Ecommerce — Catalogue, Pricing, Inventory & Stock Reservations

### Purpose & Domain
Jewellery shop product catalogue, real-time gold-rate-based pricing, GST/place-of-supply tax computation, and optimistic-locking inventory with quote/order/booking reservations.

### Feature Gate
Requires plan feature `ecommerce` **and** `tenant.operations.ecommerceEnabled` (`src/lib/ecommerce-access.js`). **Note:** No ecommerce routes exist in `staff.routes.js` or `public.routes.js`.

### Key Files
- **Routes:** `src/routes/admin-ecommerce.routes.js`, `src/routes/app.routes.js` (`/app/shop/*`)
- **Controller:** `src/controllers/ecommerce.controller.js`
- **Services:** `src/services/ecommerce.service.js`, `src/services/ecommerce-workspace-summary.service.js`
- **Libs:** `src/lib/ecommerce-pricing.js`, `src/lib/ecommerce-place-of-supply.js`, `src/lib/ecommerce-inventory.js`
- **Models:** `EcommerceCategory`, `EcommerceProduct`, `EcommerceGoldRate`, `EcommerceTaxSettings`, `EcommerceFulfilmentSettings`, `EcommerceInventory`, `EcommerceStockReservation` (`src/models/ecommerce.models.js`, `src/models/ecommerce-commerce.models.js`)

### Core Rules & Invariants
- **No Variants:** Products are single SKUs (`DRAFT` / `PUBLISHED` / `ARCHIVED`).
- **Pricing (`ecommerce-pricing.js`):**
  - `FIXED`: all-inclusive base or sale price.
  - `GOLD_RATE_BASED`: `roundHalfUp(weightMg * ratePerGramPaise / 1000)` + making charge (`FIXED_PAISE` | `PER_GRAM_PAISE` | `PERCENT_OF_GOLD`, with offers applied **only to making charge**) + stones/other charges + GST.
  - Gold rates older than **7 days** block checkout (`GOLD_RATE_STALE`).
- **Tax & Place of Supply (`ecommerce-place-of-supply.js`):** Delivery uses shipping address state; pickup uses store state. Checkout is blocked until tax readiness and store policies (shipping, returns, cancellation) are configured.
- **Inventory & Reservations (`ecommerce-inventory.js`):** `QUANTITY_TRACKED` or `MADE_TO_ORDER`. `available = onHand - activeReservations`. **Carts do not reserve stock; quotes do.** Reservations belong to a quote (15m TTL), order (transferred from quote), or booking (no TTL). Consumed exactly once (`consumeOrderStockReservationsOnce`). Uses optimistic locking (`409 INVENTORY_BUSY`) with sorted product IDs to prevent deadlocks.

---

## Module 13: Ecommerce — Cart, Quotes, Checkout, Orders, Fulfilment, Returns & Cancellations

### Purpose & Domain
End-to-end ecommerce purchase lifecycle: cart → 15-min quote → order placement → online payment (`epay_`) → fulfilment (delivery or branch pickup with sealed pickup code) → invoice PDF → returns & restocking → cancellations & refunds.

### Key Files
- **Routes:** `src/routes/admin-ecommerce.routes.js`, `src/routes/app.routes.js`
- **Services:** `ecommerce-quote.service.js`, `ecommerce-commerce.service.js`, `ecommerce-payment-intent.service.js`, `ecommerce-payment-finalize.service.js`, `ecommerce-payment-reconcile.service.js`, `ecommerce-payment-operator.service.js`, `ecommerce-payment-exception-refund.service.js`, `ecommerce-order-fulfilment.service.js`, `ecommerce-order-fulfilment-compound.service.js`, `ecommerce-order-return.service.js`, `ecommerce-order-cancellation.service.js`, `ecommerce-order-invoice.service.js`, `ecommerce-admin-order-list.service.js`, `ecommerce-admin-commerce.service.js`, `ecommerce-admin-customer-orders.service.js`
- **Libs:** `ecommerce-quote-lifecycle.js`, `ecommerce-quote-revalidation.js`, `ecommerce-order-transitions.js`, `ecommerce-refund-allocator.js`, `ecommerce-commerce-outbox.js`, `ecommerce-outbox-processor.js`, `ecommerce-admin-order-list-query.js`
- **Models:** `src/models/ecommerce-commerce.models.js` (`EcommerceCart`, `EcommerceQuote`, `EcommerceOrder`, `EcommercePaymentAttempt`, `EcommerceReturn`, `EcommerceCancellationRequest`, etc.)

### State Machines
- **Order Status:** `PENDING_PAYMENT` (30m) / `COD_PENDING_ACCEPTANCE` (120m) → `PAID` → `PROCESSING` → `READY_FOR_PICKUP` | `SHIPPED` → `DELIVERED` (+ `PAYMENT_EXPIRED`, `PAYMENT_FAILED`, `CANCELLED`, `REFUND_PENDING`, `REFUNDED`).
- **Return Status:** `PENDING_REVIEW` → `APPROVED` / `REJECTED` → `RECEIVED` → `INSPECTED` → `RESOLVED` → `CLOSED`. Only **one active return** per order. Restocking occurs only on `APPROVED_FOR_RESALE` with `confirmRestockInventory`.
- **Cancellation:** Direct cancel by customer when unpaid or COD-pending; paid/processing/ready-for-pickup requires a cancellation request (`PENDING_DECISION` → `APPROVED_PROCESSING` → `COMPLETED` | `REJECTED`). Online refunds flow through `ecommerce-refund-allocator.js`.

### Bug Hotspots & Extension Tips
- **Gotcha:** Do **not** read `successfulPaymentAttemptId` as total paid — always sum `paymentAllocations` (advance bookings have multiple attempts: advance + balance).
- **Commerce Outbox:** Topics `ecommerce.payment.succeeded|failed|expired`, `ecommerce.refund.completed`, `ecommerce.fulfilment.milestone`, `ecommerce.order.updated` → processed into FCM pushes. Always pass `session`.
- **Tests:** `tests/ecommerce-*.test.js` (~100 files), `tests/p2-ecommerce-fulfilment.test.js`.

---

## Module 14: Ecommerce — Scheme Shop Redemption

### Purpose & Domain
Allows a customer to apply a matured savings scheme (plus its making-charge waiver) toward an online jewellery shop order, paying any residual balance via PhonePe.

### Key Files
- **Services:** `src/services/ecommerce-scheme-reservation.service.js`, `src/services/ecommerce-quote.service.js`, `src/services/ecommerce-order-fulfilment.service.js`
- **Model:** `EcommerceSchemeReservation` (`src/models/ecommerce-scheme-reservation.model.js`)

### Core Flow & Invariants
1. `GET /app/shop/quotes/:id/scheme-preview` calculates scheme value, making-charge waiver, and residual cash payable.
2. Placing the order calls `reserveSchemeForOrder` inside the order transaction: creates `EcommerceSchemeReservation` (`HELD`) and a `Redemption` (`REQUESTED`). While `HELD`, counter maturity payout is blocked (`ECOMMERCE_SCHEME_HOLD_ACTIVE`).
3. **Cannot be combined with COD.**
4. On order **`DELIVERED`**, `settleLinkedOrderHold(..., "CONSUMED")` marks reservation `CONSUMED`, completes the `Redemption`, posts a `REDEMPTION_DEBIT` ledger entry (`metadata.source = "ONLINE_SHOP"`), and auto-closes the scheme to `REDEEMED`.
5. Cancellation/expiry releases the hold (`RELEASED`).
- **Doc mismatch note:** `SCHEME_SHOP_REDEMPTION_EDGE_CASES.md` says scheme ledger debits happen "only at branch" — **stale**; online shop debits post on `DELIVERED`.

---

## Module 15: Ecommerce — Advance Bookings & Policies

### Purpose & Domain
Allows a customer to pay an advance amount to lock a single quantity-tracked jewellery piece for branch pickup under a published rate-lock policy, then pay the remaining balance at billing time.

### Feature Gate
Env flag `ECOMMERCE_BOOKING_PAYMENTS_ENABLED` + ecommerce gate. Permissions: `ecommerce.booking.operate`, `ecommerce.booking.policy.publish`, `ecommerce.booking.fee.waive` (owner-only by default).

### Key Files
- **Controller:** `src/controllers/ecommerce-booking.controller.js`
- **Services:** `src/services/ecommerce-booking-availability.service.js`, `src/services/ecommerce-booking-payment-initiation.service.js`, `src/services/ecommerce-booking*.service.js`
- **Models:** `src/models/ecommerce-booking.models.js` (`EcommerceBookingPolicy`, `EcommerceBookingPolicyAssignment`, `EcommerceBooking`)

### State Machine & Invariants
- `PENDING_ADVANCE` → `CONFIRMED` → `BALANCE_PENDING` → `CONVERTED` (to a paid `EcommerceOrder`), or `CANCELLED` / `EXPIRED`.
- Policies are immutable published versions defining advance (% or fixed), rate lock (`BOOKED_RATE` | `BILLING_DAY` | `LOWER_OF_BOOKED_AND_BILLING_DAY`), payment windows, and cancellation fee.
- Stock reservations held by a booking have **no TTL**; they release only on booking cancel/expiry or convert on billing.
- Background jobs: `ecommerce-booking-expiry` (every 60s), `ecommerce-booking-reminder` (every 5m).

---

## Module 16: Ecommerce — COD, Courier Remittance, Assisted Orders, Banners & Promotions

### Purpose & Domain
Operational ecommerce extensions: Cash on Delivery with bank remittance tracking, assisted counter orders paid in-store, home/shop banners, and FCM promotion campaigns.

### Key Files
- **Services:** `ecommerce-courier-cod.service.js`, `ecommerce-cod-acceptance-expiry.service.js`, `ecommerce-assisted-order.service.js`, `ecommerce-banner.service.js`, `ecommerce-promotion-delivery.service.js`
- **Models:** `EcommerceBanner`, `EcommercePromotionCampaign`, `EcommerceCodRemittanceBatch`, `EcommerceCodRemittanceLine` (`ecommerce.models.js`, `ecommerce-commerce.models.js`)

### Core Rules
- **COD (`docs/ECOMMERCE_COD.md`):** Delivery only, pincode-gated. Staff acceptance (`COD_PENDING_ACCEPTANCE` → `PROCESSING`) **consumes stock before cash is collected**. Remittance lifecycle: `NOT_DUE` → `OWED` → `BATCH_PENDING` → `BANK_RECONCILED` | `DISCREPANCY`. No live courier API yet.
- **Assisted Counter Orders:** `POST /admin/customers/:customerId/ecommerce/counter/{options,quote,orders}` (permission `ecommerce.assisted.order`). Accepts `CASH`, `UPI`, `CARD` via a `COUNTER` payment attempt that immediately finalizes to `PAID`.
- **Banners & Promotions:** Admin banner CRUD/publish (`/app/home/banners`, `/app/shop/banners`); promotion FCM campaigns fan out via `PushBroadcast` (`docs/ECOMMERCE_PROMOTION_FCM.md`).

---

## Module 17: Digital Metals — Entitlement, Rates, Wallets, Ledger & Buy Flow

### Purpose & Domain
Jeweller-backed digital gold and silver (`GOLD`, `SILVER`, keyed by `(metal, finenessPpm)`, default `999000`). Customers purchase an entitlement at jeweller-published rates, stored in an immutable microgram ledger. No external bullion provider.

### Feature & Readiness Gates (`src/middlewares/digital-metals.middleware.js`)
- Plan feature `digitalMetals` + `operations.digitalMetalsEnabled` + not paused by tenant or platform.
- Enriched capability (`src/lib/digital-metals-capability-build.js`) requires: platform-approved tax profile + published terms + fresh rate (`<= 86400s`) for every asset before `canPlaceNewBuy` / `canPlaceNewSell` / `canPlaceRedemption` become true. Viewing holdings remains available when trading is blocked.
- **No routes in `staff.routes.js`.** Counter trades are admin routes (`digital-metals.assisted.trade`).

### Key Files
- **Routes:** `src/routes/admin-digital-metals.routes.js`, `src/routes/app.routes.js` (`/app/digital-metals/*`)
- **Controller:** `src/controllers/digital-metals.controller.js`
- **Services:** `digital-metals.service.js`, `digital-metals-phase2.service.js`, `digital-metals-phase4.service.js`, `digital-metals-ledger.service.js`, `digital-metals-buy-payment.service.js`, `digital-metals-buy-finalize.service.js`, `digital-metals-invoice.service.js`, `digital-metals-assisted.service.js`
- **Libs:** `src/lib/digital-metals-quote-engine.js` (`UG_PER_G = 1_000_000`), `src/lib/digital-metals-outbox.js`, `src/lib/digital-metals-notification-processor.js`
- **Models:** `src/models/digital-metals.models.js` (`DigitalMetalSettingsVersion`, `DigitalMetalRateVersion`, `DigitalMetalWallet`, `DigitalMetalJournal`, `DigitalMetalLot`, `DigitalMetalBuyQuote`, `DigitalMetalBuyOrder`, `DigitalMetalBuyPaymentAttempt`, `DigitalMetalOutboxEvent`, etc.)

### Core Flows & Invariants
- **Units:** Strictly **`quantityUg` (micrograms)** and integer **paise**. Never confuse with scheme `mg`.
- **Rates:** Manually published `DigitalMetalRateVersion` (rejects `sellRate > buyRate`). Digital gold can also follow the chosen Nebula city **24K** rate, before GST, with buy/sell margins (`GET/PUT /admin/digital-metals/rates/auto`). Silver stays manual. A rate published by hand today still wins. Stale rate → `STALE_RATE`.
- **Wallet & Journal (`digital-metals-ledger.service.js`):** One `DigitalMetalWallet` per `(tenantId, customerId, metal, finenessPpm)` tracking `heldUg`, `reservedUg`, `pendingBuyUg`. `DigitalMetalJournal` is immutable with unique `(walletId, sequence)` and unique `idempotencyKey`. Spending always follows **reserve → commit** (FIFO lots).
- **Buy Flow:** `POST /app/digital-metals/quotes/buy` (`BUDGET_INR` or `QUANTITY_UG`, 900s TTL) → `POST /app/digital-metals/buy-orders` (created as **`PAYMENT_PENDING`**, despite schema default `QUOTE_ACCEPTED`) → `POST .../payment-intents` (`dmpay_`) → PhonePe → `finalizeDigitalMetalBuyPaymentSuccess` (`PAYMENT_VERIFIED` → `CREDITED` once; duplicate/late goes to `REFUND_REVIEW`) → outbox generates branded invoice PDF (`invoiceStatus: READY`) + customer push + staff bell alert.

---

## Module 18: Digital Metals — Sell Flow, Payouts, Physical Redemption, Hedge Book & Operations

### Purpose & Domain
Sell-back to INR with maker-checker payouts, physical coin/bar redemption with making/delivery charge payment and fulfilment, customer risk holds, jeweller procurement & daily hedge book, document artifacts, and operations work queue.

### Key Files
- **Services:** `digital-metals-sell.service.js`, `digital-metals-sell-maintenance.service.js`, `digital-metals-redemption.service.js`, `digital-metals-redemption-charge-finalize.service.js`, `digital-metals-redemption-maintenance.service.js`, `digital-metals-delivery-address.service.js`, `digital-metals-payment-exception.service.js`, `digital-metals-document.service.js`, `digital-metals-document-artifact.service.js`, `digital-metals-statement.service.js`, `digital-metals-outbox-dispatch.service.js`, `digital-metals-notification-intent-reconcile.service.js`
- **Models:** `DigitalMetalSellOrder`, `DigitalMetalPayable`, `DigitalMetalPayout`, `DigitalMetalRedemptionOrder`, `DigitalMetalPhysicalOutEvent`, `DigitalMetalCustomerRiskHold`, `DigitalMetalProcurementEntry`, `DigitalMetalDocumentArtifact` (`src/models/digital-metals.models.js`)

### Core Flows & Invariants
- **Sell Flow:** Quote → `POST /app/digital-metals/sell-orders` (reserves metal, status `RESERVED`) → `POST .../confirm` with verified bank destination **auto-executes** in one transaction: commits reservation (debit), creates `DigitalMetalPayable` (`OPEN`), sets order to **`PAYABLE_OPEN`**. Unconfirmed `RESERVED` orders expire via `digital-metals-reservation-expiry` (every 60s). Sell settlement is metal subtotal minus sell fee. GST on configured tax lines applies to purchases and redemption charges only.
- **Maker-Checker Payouts:** `PENDING_APPROVAL` → `APPROVED` → `SUBMITTED` → `SETTLED` | `FAILED` | `UNKNOWN`. Max one in-flight payout per payable. Assisted counter sells may use cash payout.
- **Physical Redemption:** Customer selects catalogue item → quote → order reserves metal (`CHARGE_PENDING` or `CHARGE_PAID` if zero charge) → charge paid via PhonePe (`dmrpay_`; **never adds metal**) → staff fulfilment with optimistic `expectedVersion`: `CHARGE_PAID` → `FULFILMENT_ACCEPTED` → `PACKING` → (`DISPATCHED` → `COMPLETED` with optional `INVESTIGATION` loop, OR `PICKUP_READY` with pickup code → `COMPLETED`). Handover commits reservation once and writes `DigitalMetalPhysicalOutEvent`.
- **Risk Holds & Hedge Book:** `DigitalMetalCustomerRiskHold` blocks sell/redemption. `GET /admin/digital-metals/hedge/live` and procurement entries are jeweller bookkeeping only — they never gate customer buys.
- **Work Queue:** `GET /admin/digital-metals/operations/work-queue` retries failed outbox events or PDF document generation without ever re-running financial settlement.
- **Tests:** `tests/digital-metals-phase1.test.js` through `phase11*`, `tests/p1-digital-metals-sell-payment.test.js`, `tests/p4-digital-metals-buy-redemption-fulfilment.test.js`, `tests/p5-daily-hedge-book.test.js`.

---

## Module 19: Gold Leasing

### Purpose & Domain
Customers lock a portion of their Digi Gold wallet for a fixed term to earn a monthly gold bonus (basis points of lease value converted to µg at current buy rate).

### Feature Gate (`src/middlewares/gold-lease.middleware.js`)
Requires plan feature `goldLease` (off by default, toggled via `POST /platform/tenants/:id/gold-lease`) **and** Digi Gold entitlement. New leases require active Digi Gold trading. `allowExisting: true` lets tenants keep reading/servicing/closing existing leases even after the feature is turned off.

### Key Files
- **Routes:** `src/routes/admin-gold-lease.routes.js` (`/admin/gold-lease/*`), `src/routes/app.routes.js` (`/app/digital-metals/leases/*`)
- **Controller:** `src/controllers/gold-lease.controller.js`
- **Service & Lib:** `src/services/gold-lease.service.js`, `src/lib/gold-lease-schedule.js`
- **Models:** `GoldLeaseSettings`, `GoldLease`, `GoldLeaseScheduleLine` (`src/models/gold-lease.models.js`)

### Core Flow & Invariants
- Quotes at current Digi Gold buy rate and reserves customer's `DigitalMetalWallet` (`purpose: LEASE`).
- Generates schedule lines (`STUB_PLUS_MONTH`, `MONTH`, `FINAL_STUB`, `EARLY_CLOSE`).
- Staff (`gold-lease.manage`) credits due lines; bonus paise convert to µg at current buy rate, **rounded down**.
- Early close cancels future lines and optionally pays accrued bonus.
- Hourly job `gold-lease-maturity` (at `:07` IST) matures leases and releases wallet reservations.
- **Tests:** `tests/gold-lease.test.js`, `tests/gold-lease-schedule.unit.test.js`.

---

## Module 20: Gold Rates, AKGSMA Auto-Rates, Nebula City Rates & Aira Gold Board / Sell Quotes

### Purpose & Domain
Manages SwarnaGrow's **three separate gold rate systems**, optional automated scraping of the AKGSMA Kerala gold board, optional Nebula city rates as an add-on, and the public Aira Gold website rate board & sell-quote intake.

### Three Separate Rate Systems
| System | Model | Granularity | Used By |
|---|---|---|---|
| **Scheme 22K** | `GoldRate` (`operations.models.js`) | Calendar `effectiveDate`, optional `branchId` (branch overrides tenant) | Scheme payments, maturity (`src/lib/gold-rate-lookup.js`) |
| **Ecommerce** | `EcommerceGoldRate` (`ecommerce.models.js`) | Per purity (`18K`/`22K`/`24K`), `effectiveAt` | Ecommerce pricing |
| **Digital Metals** | `DigitalMetalRateVersion` (`digital-metals.models.js`) | Buy & sell rates per `(metal, finenessPpm)` | Digital metals, gold leasing |

### Key Files
- **Routes:** `src/routes/admin-config.routes.js` (`/admin/gold-rate*`), `src/routes/admin-aira.routes.js` (`/admin/aira/sell-quotes*`), `src/routes/public.routes.js` (`/public/aira/*`)
- **Controllers:** `src/controllers/auto-rates.controller.js`, `src/controllers/aira.controller.js`
- **Services:** `src/services/auto-rates.service.js`, `src/services/nebula-metals.service.js`, `src/services/aira-gold.service.js`, `src/services/gold-rate-notification.service.js`
- **Libs & Middleware:** `src/lib/akgsma-board.js`, `src/lib/nebula-metals.js`, `src/lib/auto-rates.js`, `src/lib/aira-sell-quote.js`, `src/lib/daily-22k-history.js`, `src/middlewares/aira.middleware.js`
- **Models:** `AiraGoldBoardReading` (global, no `tenantId`), `NebulaMetalRateReading`, `AiraSellQuote` (`src/models/aira.models.js`, `src/models/nebula.models.js`)

### Core Rules
- **AKGSMA auto-rates (`auto-rates-sync`, every 10m 08:00–20:50 IST):** Fetches AKGSMA board once globally; accepts only if dated today and price delta `<= 10%`. Writes `source: AKGSMA_AUTO` (+ optional tenant margin) for opted-in tenants that kept the AKGSMA source. **Never overwrites a manual rate entered for today.**
- **Nebula city rates (`nebula-rates-sync`, every 10m 08:00–22:50 IST):** Add-on next to AKGSMA. Jeweller picks a city (default Ernakulam) and an apply interval. Stores **pre-GST** prices. Scheme uses 22K; store can use 18K/22K/24K; digital gold uses 24K. Writes `source: NEBULA_AUTO`. Needs `NEBULA_METALS_API_KEY`.
- **Aira Gold Board (open CORS):** `GET /public/aira/gold-rate` (15-min refresh throttle; falls back to last stored board as stale on parse failure). `POST /public/aira/sell-quotes` ties to tenant code `AIRA`, applies a fixed 3% service charge, and fires a staff alert. Admin list/contact gated by `requireAiraTenant()`.
- **Tests:** `tests/auto-rates.test.js`, `tests/nebula-auto-rates.test.js`, `tests/aira-gold-board.test.js`, `tests/gold-rate-*.test.js`.

---

## Module 21: AI Assistant ("Sidekick")

### Purpose & Domain
Natural-language analytics & operations copilot for tenant admins, powered by Gemini function calling with strict server-side tenant/branch isolation and PII exclusion.

### Key Files
- **Route & Controller:** `src/routes/assistant.routes.js` (`/admin/assistant/*`), `src/controllers/assistant.controller.js`
- **Services:** `src/services/assistant/assistant.service.js`, `src/services/assistant/agent/agent.service.js`, `tools.js`, `query-data.js`, `semantic-layer.js`, `number-guard.js`, `turn-context.js`, `agent-export.service.js`, `guides.js`, `guide-catalog.js`, `query-compiler.js` (legacy router engine)
- **Integrations:** `src/integrations/llm/provider.js`, `gemini-agent.js`, `gemini.js`
- **Models:** `AssistantConversation`, `AssistantMessage`, `AssistantUsageDaily` (`src/models/assistant.models.js`)

### Core Flow & Safety
- Routes: `POST /chat`, `POST /chat/stream` (SSE), `POST /export` (`report.export`), CRUD `/conversations*` (`report.read`), rate-limited via `assistantChatRateLimit`.
- Default engine (`ASSISTANT_ENGINE=agent`) exposes tools: `query_data`, `run_report`, `collection_trend`, `find_customer`, `customer_overview`, `help_articles`, `final_answer`.
- **Safety:** `tenantId`/`branchId` injected server-side into every tool call; `semantic-layer.js` strips KYC, bank details, and secrets; `number-guard.js` prevents hallucinated figures; daily question cap (`ASSISTANT_DAILY_QUESTION_LIMIT`); 2-min Redis response cache.
- **Env:** `ASSISTANT_ENABLED`, `GEMINI_API_KEY`, `ASSISTANT_MODEL`, `ASSISTANT_MAX_STEPS`, `ASSISTANT_DAILY_QUESTION_LIMIT`.
- **Tests:** `tests/assistant-*.test.js`. **Docs:** `docs/SIDEKICK_AGENT.md`.

---

## Module 22: Analytics, Dashboards, Reports & Async Exports

### Purpose & Domain
Admin dashboard KPIs, charts, operational queues (dues, overdues, defaulters, maturities), 17 structured report builders, and async CSV/XLSX/PDF exports uploaded to S3.

### Key Files
- **Routes & Controller:** `src/routes/admin-analytics.routes.js`, `src/controllers/analytics.controller.js`
- **Services:** `src/services/reporting.service.js`, `src/services/admin-summary.service.js`, `src/services/export-expiry.service.js`, `src/services/report-builders/*.report.js`
- **Lib:** `src/lib/export-authority.js`
- **Model:** `ExportJob` (`src/models/operations.models.js`)

### 17 Report Keys (`src/services/report-builders/index.js`)
`COLLECTION`, `OUTSTANDING`, `ENROLMENT`, `STAFF_PERFORMANCE`, `SCHEME_REGISTER`, `DEFAULTER`, `MATURITY_REDEMPTION`, `GOLD_ACCRUAL`, `CUSTOMER_LEDGER`, `CASH_HANDOVER`, `REMINDER_DELIVERY`, `BRANCH_PERFORMANCE`, `SCHEME_PERFORMANCE`, `CUSTOMER_PERFORMANCE`, `ECOMMERCE_SALES`, `ECOMMERCE_ORDERS_FULFILMENT`, `ECOMMERCE_PRODUCTS`, `DIGITAL_METALS_TRADING`, `DIGITAL_METALS_ORDERS`, `DIGITAL_METALS_HOLDINGS`, `DIGITAL_METALS_REDEMPTION`.

### Core Invariants
- Exports are capped at a **5-year date range** with no row cap (`LOCKED_BUSINESS_DECISIONS.md` #9).
- `export-authority.js` snapshots the caller's branch scope onto `ExportJob` so async workers (`exports` queue) can never leak other branches' data.
- `export-artifact-cleanup` runs daily at 02:30 IST to remove expired S3 files.
- **Tests:** `tests/exports.test.js`, `tests/export-branch-scope.test.js`, `tests/report-limits.test.js`, `tests/admin-reports.test.js`.

---

## Module 23: Branded PDF Document Engine

### Purpose & Domain
Unified, Unicode-aware (`NotoSans-Regular.ttf` / `NotoSans-Bold.ttf`, supports `₹` natively) PDFKit rendering engine that applies each jeweller's logo, brand colours, address, GSTIN, and QR verification code across all customer- and tenant-facing PDFs.

### Key Files
- **Core Engine:** `src/lib/branded-document-pdf.js` (`createBrandedDoc`, `loadDocumentBrand`, `platformDocumentBrand`, `drawDocumentHeader`, `drawInvoiceIntro`, `drawTable`, `drawTotals`, `drawDocumentClose`, `finishDocument`, `loadUploadPng`)
- **Fonts:** `src/assets/fonts/NotoSans-Regular.ttf`, `src/assets/fonts/NotoSans-Bold.ttf`
- **Document Renderers:**
  - `src/lib/scheme-payment-receipt-pdf.js` — scheme payment receipt
  - `src/lib/customer-statement-pdf.js` — customer scheme statement
  - `src/lib/ecommerce-order-invoice-pdf.js` + `src/services/ecommerce-order-invoice.service.js` — ecommerce tax invoice
  - `src/lib/digital-metals-buy-invoice-pdf.js` + `src/services/digital-metals-invoice.service.js` — Digi Gold/Silver buy tax invoice
  - `src/lib/digital-metals-document-pdf.js` + `src/lib/digital-metals-document-pdf-fields.js` + `src/services/digital-metals-document-artifact.service.js` — sell acknowledgement, payout receipt, redemption charge receipt, handover receipt
  - `src/lib/digital-metals-statement-pdf.js` — Digi Gold/Silver account statement
  - `src/services/subscription-invoice-pdf.service.js` — platform SaaS subscription invoice (uses `platformDocumentBrand`)

### Invariants & Tips
- Logo images are loaded from S3/mock storage via `loadUploadPng` and normalized with `sharp`.
- Colour contrast (`inkOn`, `mixHex`) auto-adjusts text colour for light/dark tenant primary hex colours.
- **Tests:** `tests/branded-document-pdf.test.js`.

---

## Module 24: Notifications, FCM Push Broadcasts, Realtime Sockets & Staff Bell Alerts

### Purpose & Domain
Delivers transactional and marketing push notifications via Firebase Cloud Messaging (FCM), customer realtime events over Socket.IO, and in-portal admin bell alerts with Redis pub/sub fan-out.

### Key Files
- **Integrations:** `src/integrations/push.provider.js`
- **Libs:** `src/lib/push-payload.js`, `src/lib/fcm-message-build.js`, `src/lib/ios-payment-return-notice.js`
- **Services:** `device-registration.service.js`, `push-broadcast.service.js`, `push-delivery.service.js`, `customer-notification.service.js`, `src/services/staff-notifications/staff-alerts.js`, `staff-notification.service.js`
- **Realtime:** `src/realtime/customer-socket.js` (path `/realtime`, room `customer:{tenantId}:{customerId}`), `src/realtime/staff-socket.js` (namespace `/staff`, Redis pub/sub channel `sg:staff-notify`)
- **Models:** `DeviceRegistration` (`device-registration.model.js`), `PushDeviceDelivery` (`push-device-delivery.model.js`), `Message` (`operations.models.js`), `StaffNotification` (`staff-notification.models.js`, 60-day TTL)

### Core Rules & Invariants
- **WhatsApp is REMOVED.** Any WhatsApp message fails with `WHATSAPP_REMOVED` (`docs/WHATSAPP_MESSAGING_REMOVAL_MAP.md`). Never build new WhatsApp flows.
- **Customer Apps share one Firebase project** (`docs/FCM_CUSTOMER_APP_INTEGRATION.md`).
- **Push Broadcasts:** Fan out in chunks on `maintenance` queue; recovery job `push-broadcast-recover` runs every 60s.
- **Staff Bell Alerts (`staff-alerts.js`):** Always called **after** DB commits and **never throw** (swallow/log errors so alerts cannot break business transactions). Filtered by required permission and branch on `GET /admin/notifications`.
- **Tests:** `tests/staff-notifications.test.js`, `tests/staff-alert-events.test.js`, `tests/digital-metals-purchase-notice.test.js`.

---

## Module 25: Supporting Modules (Uploads, Grievances, Data Backups, Legal Pages, Branding, Usage Reports)

### 25.1 Uploads & Malware Scanning
- **Files:** `src/controllers/upload.controller.js`, `src/services/upload.service.js`, `src/integrations/storage.provider.js`, `src/routes/mock-storage.routes.js`
- **Flow:** Presign → `PUT .../uploads/:id/content` (raw proxy to S3 or direct S3) → Complete (enforces purpose allow-lists, size limits, and file-signature checks) → Attach.

### 25.2 Grievances (Customer Support Tickets)
- **Files:** `src/services/grievance.service.js`, `Grievance` (`src/models/governance.models.js`)
- **Flow:** Customer opens ticket (`/app/grievances`); SLA computed by priority; staff/admin assign, reply, and resolve (`grievance.{read,assign,reply,resolve}`). Hourly job `grievance-auto-close` closes `RESOLVED` tickets after 7 days.

### 25.3 Data-Backup Emails
- **Files:** `src/controllers/data-backup.controller.js`, `src/services/data-backup/{data-backup.service.js,build-backup.js,datasets.js}`, `src/models/data-backup.models.js`, `src/integrations/mailer.js`
- **Flow:** Scheduled (`data-backup-enqueue` at 05:00 IST → `backups` queue) or manual trigger builds a zip (Excel + JSON, stripping passwords/OTPs/tokens/gateway payloads), uploads privately to S3, and emails a link (`BACKUP_PAGE_BASE_URL/backup/<code>`). Public download verifies link-token hash and issues a 15-min signed URL. Requires SMTP config. (`docs/data-backup-emails.md`)

### 25.4 Legal Pages & Custom Branding
- **Legal Pages:** `src/services/legal-pages.service.js`, `src/lib/legal-templates.js`, `src/lib/html-sanitize.js`, `GET /public/legal/:tenantCode/:kind` (template or platform-set sanitized custom HTML).
- **Custom Branding:** `src/services/custom-branding.service.js`, `GET /admin/branding/theme` (enabled per tenant by platform via `customBranding.enabled`; login screen is never white-labelled).

### 25.5 OTP Usage & Online Payment Reports
- **Files:** `src/controllers/usage-reports.controller.js`, `src/services/otp-usage/{otp-usage-recorder.js,otp-usage-report.service.js}`, `src/services/online-payments-report.service.js`, `src/models/otp-usage.models.js` (`OtpEvent`, `OtpDailyUsage`).
- **Routes:** `/admin/settings/otp-usage`, `/platform/reports/*` (`docs/otp-and-online-payment-tracking.md`).

---

## Module 26: Background Infrastructure (Queues, Workers, Schedulers, Outbox & Change-Stream Triggers)

### Purpose & Domain
Guarantees reliable asynchronous execution across 8 BullMQ queues, a transactional outbox with sub-second MongoDB change-stream wake-ups, fair multi-tenant batching, lease reclamation, and 26 repeatable jobs.

### Key Files
- **Queues & Dispatcher:** `src/queues/index.js`, `src/queues/dispatcher.js`, `src/queues/dispatch-triggers.js`, `src/services/dispatch.service.js`, `src/lib/dispatch-lease.js`, `src/lib/queue-health.js`, `src/lib/worker-heartbeat.js`
- **Workers:** `src/workers/index.js`, `src/workers/processors.js`
- **Schedulers:** `src/schedulers/index.js`, `src/schedulers/repeatable-jobs.js` (single source of truth for all cron schedules)
- **Vercel Cron Fallback:** `api/cron/queue-tick.js`

### Queues & Concurrency
| Queue | Purpose | Concurrency |
|---|---|---|
| `messages` | FCM push delivery | `MESSAGE_WORKER_CONCURRENCY` (40) |
| `webhooks` | PhonePe webhook processing | 10 |
| `outbox` | Transactional outbox → notifications/side effects | 20 |
| `exports` | Report CSV/XLSX/PDF generation | 2 |
| `backups` | Zip data-backup builds | `DATA_BACKUP_CONCURRENCY` (4) |
| `scheduler` | Daily/hourly scheme, rates, backups, settlement | 1 |
| `payments` | Payment expiry & PhonePe reconciles | 2 |
| `maintenance` | Lease reclaims, ecommerce expiries, push fan-out, Digi Gold outbox | 2 |

### Transactional Outbox + Change-Stream Wake-Ups (`dispatch-triggers.js`)
1. Business services write domain state + `OutboxEvent` / `Message` / `WebhookEvent` / `DigitalMetalOutboxEvent` in the **same MongoDB transaction** (`session` mandatory).
2. On the long-lived API (`src/server.js`), `dispatcher.js` polls every 2s, lease-claims rows fairly across tenants, and enqueues BullMQ jobs with deterministic `jobId`s.
3. **Instant payment pushes:** `dispatch-triggers.js` opens **one** DB-level MongoDB change stream matching inserts on `OutboxEvent`, `WebhookEvent`, `DigitalMetalOutboxEvent`, and transactional `Message` (`dispatchPriority: 0`), waking the matching drain within ~20ms (`createKicker`). Marketing broadcasts (`dispatchPriority > 0`) stay on the 2s poll so they never starve payment notifications. Toggle via `DISPATCH_CHANGE_STREAMS_ENABLED`.
4. `dispatch-reclaim` and `webhook-reclaim` (every 60s) recover expired leases.
- **Tests:** `tests/dispatch-triggers.test.js`, `tests/phase4-cron-auth.test.js`.

---

## Appendix A: Complete Model Directory

All 26 model files are re-exported from `src/models/index.js`:

| File | Models |
|---|---|
| `identity.models.js` | `Tenant`, `Branch`, `User`, `Session`, `Signup`, `PasswordResetToken` |
| `customer.model.js` | `Customer` |
| `scheme.models.js` | `SchemePlan`, `Scheme`, `LedgerEntry` |
| `enrolment-operation.model.js` | `EnrolmentOperation` |
| `payment.models.js` | `Payment`, `PaymentLink`, `PaymentIntent`, `PaymentRefund`, `PostSettlementRefundCase` |
| `operations.models.js` | `CashHandover`, `CashAdjustment`, `CashStaffCustody`, `Redemption`, `Message`, `GoldRate`, `ExportJob`, `OutboxEvent` |
| `governance.models.js` | `AuditEvent`, `WebhookEvent`, `IdempotencyRecord`, `ErrorLog`, `Grievance` |
| `platform.models.js` | `SubscriptionPlan`, `Invoice` |
| `counter.model.js` | `Counter` |
| `device-registration.model.js` | `DeviceRegistration` |
| `push-device-delivery.model.js` | `PushDeviceDelivery` |
| `reminder-daily-quota.model.js` | `ReminderDailyQuota` |
| `gateway-settlement.models.js` | `SettlementRun`, `SettlementItem`, `SettlementMismatch` |
| `ecommerce.models.js` | `EcommerceCategory`, `EcommerceProduct`, `EcommerceBanner`, `EcommerceGoldRate`, `EcommerceTaxSettings`, `EcommerceFulfilmentSettings`, `EcommercePromotionCampaign` |
| `ecommerce-commerce.models.js` | `EcommerceInventory`, `EcommerceStockReservation`, `EcommerceCart`, `EcommerceQuote`, `EcommerceOrder`, `EcommercePaymentAttempt`, `EcommerceReturn`, `EcommerceCancellationRequest`, `EcommerceCodRemittanceBatch`, `EcommerceCodRemittanceLine` |
| `ecommerce-booking.models.js` | `EcommerceBookingPolicy`, `EcommerceBookingPolicyAssignment`, `EcommerceBooking` |
| `ecommerce-scheme-reservation.model.js` | `EcommerceSchemeReservation` |
| `digital-metals.models.js` | `DigitalMetalSettingsVersion`, `DigitalMetalRateVersion`, `DigitalMetalWallet`, `DigitalMetalJournal`, `DigitalMetalLot`, `DigitalMetalBuyQuote`, `DigitalMetalBuyOrder`, `DigitalMetalBuyPaymentAttempt`, `DigitalMetalSellOrder`, `DigitalMetalPayable`, `DigitalMetalPayout`, `DigitalMetalRedemptionOrder`, `DigitalMetalPhysicalOutEvent`, `DigitalMetalCustomerRiskHold`, `DigitalMetalProcurementEntry`, `DigitalMetalDocumentArtifact`, `DigitalMetalOutboxEvent` |
| `gold-lease.models.js` | `GoldLeaseSettings`, `GoldLease`, `GoldLeaseScheduleLine` |
| `aira.models.js` | `AiraGoldBoardReading`, `AiraSellQuote` |
| `assistant.models.js` | `AssistantConversation`, `AssistantMessage`, `AssistantUsageDaily` |
| `demo.models.js` | `DemoTemplate`, `DemoTemplateVersion`, `DemoTemplateChunk`, `DemoInstance`, `DemoEvent`, `LandingDemoRequest` |
| `data-backup.models.js` | `DataBackupRun` |
| `otp-usage.models.js` | `OtpEvent`, `OtpDailyUsage` |
| `staff-notification.models.js` | `StaffNotification` |
| `schema-helpers.js` | `baseOptions`, `tenantField`, `stringId`, `immutablePlugin` |

---

## Appendix B: Bug-Fix & Feature-Development Playbooks

### Picking Up a Bug Fix
1. **Reproduce via API:** Capture method, path, headers (`X-Idempotency-Key`, `X-Checkout-Channel`, `x-acting-branch-id`), body, and `traceId` from the error response.
2. **Locate the code:** `rg "router\.(get|post|patch|put|delete)\(\"/path" src/routes` or `rg "ERROR_CODE" src`.
3. **Classify the root cause:**
   - *403 / wrong data:* Check `src/constants/permissions.js`, `tenantScope`, and branch filters in the service.
   - *State error:* Check `src/constants/enums.js` and the module's transition helper.
   - *Money/weight mismatch:* Check units (**paise**, **mg**, **µg**), `src/lib/money.js`, and `decimal.js` rounding modes.
   - *Stuck/duplicate payment:* Inspect `Payment`/attempt, `WebhookEvent`, `reconcileAttempts`, `requiresReview`, and `gatewayAccountKey`.
   - *Job didn't run:* Check `npm run ops:inspect`, `/health/ready`, worker heartbeats, and whether the flow relied on Vercel running the dispatcher (Vercel does **not** run `dispatcher.js` or Socket.IO).
4. **Write a failing test first** in the closest `tests/*.test.js`.
5. **Fix adhering to all 11 Golden Rules.** If prod data is corrupted, write an idempotent `scripts/patch-*.js` with `--dry-run` (never mutate ledger rows; post reversals).
6. **Verify:** Run targeted tests + `npm run check`.

### Building a New Feature
1. **Design gates:** Plan feature (`plan-features.js`), tenant operations toggle, platform capability, or module middleware.
2. **Permissions:** Add to `src/constants/permissions.js` (`Permission`, `ROLE_PERMISSIONS`, and `AGENT_CAPABILITY_GRANTS` if agents need it).
3. **Models:** Use `baseOptions`, `tenantField`, integer money/weights, `immutablePlugin` (if ledger), explicit indexes. Export in `src/models/index.js` and **register in `src/lib/demo-clone-registry.js`**. Sync indexes with `npm run db:sync-indexes:dry-run` then `--apply`.
4. **Validators:** Add Zod schemas in `src/validators/<domain>.validators.js` using primitives from `common.validators.js`.
5. **Route & Controller:** Thin controller + `validate(...)` + `idempotent` (for mutations) + `guarded(Permission.X, ...)`.
6. **Service:** Scope by `req.scope`, wrap multi-doc writes in `withTransaction`, keep provider I/O outside transactions, pass `session` to outbox calls, emit `AuditEvent` and post-commit `staff-alerts`.
7. **Background jobs (if needed):** Register in `src/schedulers/repeatable-jobs.js` and implement idempotent lease-based handler in `src/workers/processors.js`.
8. **Contracts:** Update `docs/contract-routes.lock` (required by `npm run check`) and relevant `docs/API_CONTRACT_*.md` / `docs/FLUTTER_*.md`.
9. **Tests:** Cover happy path, permission denial, branch isolation, idempotent replay, and concurrency.
10. **Gate:** Run targeted tests + `npm run check`.

---

## Appendix C: Known Doc-vs-Code Mismatches & Sharp Edges

| Area | Older Docs Say | Actual Code Behaviour |
|---|---|---|
| Flexible `ONE_FREE_INSTALLMENT` | Equals 1 cycle cap (`LOCKED_BUSINESS_DECISIONS.md` #3) | Returns `0` (`src/lib/scheme-benefit.js`) — confirm with product before changing |
| Ecommerce scheme ledger debit | "Only at branch" (`SCHEME_SHOP_REDEMPTION_EDGE_CASES.md`) | Posted at `DELIVERED` with `metadata.source = "ONLINE_SHOP"` |
| Digital-metal order IDs | `DM-BUY-…` (`DIGITAL_METALS_API_CONTRACT.md`) | `dmpay_`, `dmrpay_`, `dmref_`, `dmrref_` |
| Repeatable job schedules | Older times in `OPERATIONS.md` | Trust `src/schedulers/repeatable-jobs.js` |
| Demo session enforcement | `Session` comment says "not yet enforced" | Enforced in `auth.middleware.js` and token refresh |
| Digital-metal buy initial status | Schema default `QUOTE_ACCEPTED` | Service writes `PAYMENT_PENDING` |
| Digital-metal sell `EXECUTED` | Exists in enum | Confirmation writes `PAYABLE_OPEN` directly |
| Unit trap | — | Schemes = **mg**, Digital Metals & Gold Lease = **µg**, Money = **paise** |
| Vercel vs Render | — | Vercel has **no** dispatcher, **no** Socket.IO, **no** BullMQ workers |
| Production boot fail-closed | — | `src/config/env.js` & `production-boot-checks.js` refuse boot on placeholder secrets, mock providers, localhost URLs, missing S3/malware scanner, or live tenants with sandbox PhonePe |
