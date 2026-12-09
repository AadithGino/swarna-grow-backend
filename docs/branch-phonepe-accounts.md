# Branch PhonePe accounts

A branch can have its own PhonePe merchant, so its online money settles to its own bank account.
Branches without one keep using the shop's main PhonePe account. The mobile app needs no change:
it opens the checkout link the backend returns.

## Which account takes a payment

| Payment | Account |
|---|---|
| Scheme instalment (app, web portal, staff QR) | The scheme's branch |
| Payment link | The scheme's branch |
| Online store pickup order, booking advance and balance | The pickup branch |
| Online store home delivery | Main |
| Digital Gold and Silver | Main |

A branch account takes new payments only when it is **verified and switched on**. Otherwise that
branch uses the main account.

## Guarantees

- Each payment stores `gatewayAccountKey` (`MAIN` or `branch:<branchId>:<accountId>`) before PhonePe
  is called. Status checks, reconcile, expiry, refunds and refund status always use that account.
  A missing key means MAIN (every payment made before this change).
- Accounts are never deleted. **Pause** stops new payments; old payments still resolve.
- Saving a **different client ID or environment** creates a new account and retires the old one,
  so earlier payments still go to the merchant that took them. The same client ID with a new secret
  updates the account in place and keeps it switched on if PhonePe accepts it.
- If a stored branch account cannot be found, the payment is retried later. It is never checked
  against the main merchant (which would answer "not found" and could fail a paid order).
- Webhooks: every merchant uses the shop's existing URL `/api/v1/webhooks/phonepe/:tenantId`. The
  backend accepts the webhook login of any of the shop's accounts.
- Settlement: one run per account per day. Upload each PhonePe statement against its account.

## Deploy

1. Deploy the backend and the admin app.
2. Run once, before switching on the first branch account:
   ```
   node --env-file=.env scripts/migrate-settlement-run-account-index.js --dry-run
   node --env-file=.env scripts/migrate-settlement-run-account-index.js --apply
   ```
   It marks existing settlement runs as the main account and replaces the
   `(tenantId, businessDate, provider)` unique index. Without it, a second settlement run for the
   same day fails.

## Set up a branch (platform panel → jeweller → Setup → Branch payment accounts)

1. The jeweller completes PhonePe merchant onboarding for that branch (its own KYC and bank account).
2. **Add account**: client ID, secret, version, environment, webhook username and password. Saving
   checks the credentials with PhonePe.
3. In that merchant's PhonePe dashboard, set the webhook URL shown in the dialog (the same as the
   main account) with the username and password you entered.
4. **Switch on**.

## API

- `PUT /platform/tenants/:tenantId/integrations/payment-gateway/branches/:branchId`: save and verify
- `POST …/branches/:branchId/verify`: verify again
- `PATCH …/branches/:branchId` `{ "active": true | false }`: switch on or pause (on needs verified)
- `GET /platform/tenants/:tenantId`: `integrations.branchPaymentAccounts`, one entry per branch
- `GET /admin/gateway/accounts`: accounts a jeweller can upload settlement statements for
- `POST /admin/gateway/settlement-runs/upload`: optional `gatewayAccountKey`
