# OTP usage and online payment tracking

## OTP usage

Every OTP send request is recorded, whatever the result, so jewellers and the platform can see how
many SMS go out and whether customers manage to log in.

- **What's recorded** (`OtpEvent`, one row per request, kept 90 days):
  - jeweller (empty for jeweller sign-up)
  - purpose: login, sign-up, password reset
  - SMS channel, and who paid: `TENANT` (the jeweller's own Message Central account), `PLATFORM`, or `NONE` (mock)
  - result: `SENT`, `REUSED` (the provider already had a live code, so no new SMS), `FAILED`,
    `RATE_LIMITED`, `COOLDOWN`, `NOT_CONFIGURED`
  - whether the code was entered (`verifiedAt`) and how many wrong codes were typed
- **What's never stored:** the code, or the full mobile number. The number is kept masked for display,
  plus a salted hash (`INTEGRATION_ENCRYPTION_KEY`) so staff can search by number.
- **Daily counts** (`OtpDailyUsage`, kept long term): per jeweller, IST day, purpose, channel and
  payer: requested, sent, reused, failed, blocked, verified, wrong attempts. Dashboards read these.
- **Where it hooks in:** `otp.provider.js` wraps `send` and the verify step. Writes run in the
  background and can never block or fail a login. Counter handover codes go by push, not SMS, so
  they aren't counted.

**Alerts** (per jeweller):
- `OTP_SPIKE`: today has 50 or more requests and at least 3× the daily average of the previous 14 days.
- `OTP_LOW_VERIFY`: in the last 7 days, 30 or more codes were delivered and under 40% were entered.
  Bots requesting codes (SMS pumping) look like this.

## Online payments

Every online checkout leaves a row when it starts: a scheme `Payment` (mode `ONLINE_GATEWAY`) or a
store `EcommercePaymentAttempt`. The reports read those rows directly; nothing is copied.

- **Attempts:** rows created in the range.
- **Success rate:** paid ÷ (paid + failed). Pending rows are left out.
- **Sources:** scheme payments in the app, payment links (payments linked from a `PaymentLink`), and the online store.
- **By PhonePe account:** main, or each branch account.
- **Failure reasons:** read from the stored PhonePe payload (`errorCode`, expired, cancelled) and our own cancellation reasons.
- **Stuck in pending:** still pending after 30 minutes.

**Alerts** (per jeweller):
- `LOW_SUCCESS_RATE`: under 50% with 20 or more finished attempts in the range.
- `SUCCESS_RATE_DROP`: today is more than 25 points below the earlier days (10 or more finished today).
- `WEBHOOK_LOGIN_FAILING`: 3 or more PhonePe webhooks with `SIGNATURE_FAILED` in 24 hours. The
  webhook username or password is probably wrong.
- `WEBHOOK_PROCESSING_FAILING`: 3 or more failed or dead-lettered PhonePe webhooks in 24 hours.

## Payments list

- **Search:** `q` also matches the PhonePe transaction ID and our PhonePe order ID (exact match, indexed).
- **Account filter:** `gatewayAccountKey=MAIN` (this also matches older rows with no key) or `branch:<branchId>:<accountId>`.
- **`gateway` block:** each row (and `GET /admin/payments/:id`) has `{ accountKey, accountLabel,
  merchantOrderId, transactionId, instrument, failureReason }`. It's null for offline payments.
- The raw `providerPayload` is no longer sent to the panel.

## API

Jeweller admin:
- `GET /admin/payments/online-summary?from&to&branchId&gatewayAccountKey` (`report.read`). Branch staff stay on their own branch.
- `GET /admin/settings/otp-usage?from&to` (`settings.read`)
- `GET /admin/settings/otp-usage/events?mobile&cursor&limit` (`settings.read`). `mobile` must be the full number.

Platform:
- `GET /platform/reports/online-payments?from&to`
- `GET /platform/reports/otp-usage?from&to`: includes `estimatedPlatformCostPaise` when `OTP_SMS_COST_PAISE` is set.
- `GET /platform/tenants/:tenantId/online-payments`, `/otp-usage`, `/otp-usage/events`

`from`/`to` are IST dates (YYYY-MM-DD, inclusive). The default is the last 30 days, and the range can be up to 400 days.

## Deploy

1. Production doesn't create indexes automatically. Run `node --env-file=.env scripts/sync-indexes.js --dry-run`, then `--apply`, once. It creates:
   - the OTP collections (including the 90-day expiry on `OtpEvent`)
   - the new payment indexes (`gatewayMerchantOrderId`, and `mode` + `createdAt`)
   - the backup `deleteAfter` index
2. Optional: `OTP_SMS_COST_PAISE=<paise per SMS>` shows an estimated cost on the platform dashboard (platform only).
3. OTP counts start from the deploy. Earlier OTPs were never recorded. Online payment reports cover past payments too.
