# Emailed data backups

Each jeweller can get a full copy of their data by email, set in **Settings → Data backup**.

- **When:** 5:00 AM IST. Daily (every day), weekly (Mondays) or monthly (the 1st).
- **Who:** up to 5 email addresses. Changing the settings, "Send a backup now" and downloading
  need the `settings.write` permission (owner or admin). Branch managers can view only.
- **What:** one zip containing `data.xlsx` (one sheet per dataset; ₹ and grams), `json/<dataset>.json`
  (as stored; paise and milligrams), `manifest.json` and `README.txt`.
  Datasets: branches, staff, customers, scheme plans, schemes, payments, refunds, ledger,
  redemptions, gold rates, cash handovers and adjustments, store products/orders/bookings,
  Digi Gold wallets and journal, gold leases, support tickets, last 31 days of audit log.
  Never included: passwords, sessions, OTPs, tokens, sealed values, gateway credentials or raw
  gateway payloads, push tokens. KYC numbers are stored masked; ID images are not included.
- **How it's delivered:** the zip is stored privately in S3 (kept per the retention table below). The email links to
  `<BACKUP_PAGE_BASE_URL>/backup/<code>`, a public page showing the shop name, backup type, data
  time, size and counts, with a Download button.
  - The link works until the file's keep period ends. Only a SHA-256 of the code is stored.
  - Each Download click gets a fresh 15-minute signed S3 URL; the bucket is never public.
  - Downloads are logged (time, IP, browser) and shown in Settings.
  - **Turn off link** in Settings disables a link for good; the file stays downloadable from Settings.
- **Reliability:** one scheduled backup per jeweller per IST day (`runKey`), 3 attempts with
  backoff, a processing lock so two workers never handle the same backup, failures shown in
  Settings. "Send a backup now" is limited to once an hour.
- **Scale:** backups run on their own `backups` queue (`DATA_BACKUP_CONCURRENCY`, default 4), so
  exports, imports and receipts aren't held up at 5 AM. Rows stream from the database in insertion
  order with no sort, and reads go to a secondary when the database has one (`secondaryPreferred`;
  on a single server it reads the primary as before).

## Retention

The tier is set from the IST date the backup is made:

| Backup | Kept for | Rule |
|---|---|---|
| Daily | 7 days | any day that isn't Monday or the 1st |
| Weekly | 35 days (5 weeks) | made on a Monday |
| Monthly | 365 days (12 months) | made on the 1st (wins over Monday) |
| "Send a backup now" | 30 days | any manual backup |

So a daily subscriber always has the last week, the last 5 Mondays and the last 12 month-starts.

- **App cleanup (the main mechanism):** each backup stores `retentionTier` and `deleteAfter`. The
  02:30 IST maintenance job (`export-artifact-cleanup`) deletes expired files and sets
  `fileDeletedAt`; the row stays for history. A file already gone counts as deleted; other storage
  errors are retried the next night. Backups being worked on are skipped.
- **After removal:** the email link shows "This backup has been removed" with the dates (HTTP 410
  `BACKUP_REMOVED`), and Settings shows "Removed <date>" with no Download button.
- **S3 backstop:** uploads are tagged `swarna-retention=<daily|weekly|monthly|manual>`. Lifecycle
  rules expire each tag 7 days after the app's period (14 / 42 / 372 / 37 days), move monthly
  files to Glacier Instant Retrieval after 30 days, and clear unfinished multipart uploads after 7 days.
  If the role can't tag objects, uploads go through untagged (a warning is logged) and only the
  app cleanup applies.

## Deploy

1. `npm install` (adds `nodemailer` and `archiver`).
2. Set on the API (Vercel) **and** the worker (Render). The backup is built and emailed by the
   worker, so a missing value there is the most common reason backups don't arrive:
   ```
   SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS
   MAIL_FROM="Swarna Grow <backups@your-domain>"
   BACKUP_PAGE_BASE_URL=https://<admin app address>
   ```
   Until both SMTP and `BACKUP_PAGE_BASE_URL` are set, Settings shows "not set up on the server",
   and backups fail with a clear message instead of sending broken links.
   For good deliverability, send from your own domain with SPF and DKIM set up.
3. Restart the worker and run `npm run scheduler` once (Render cron in `render.yaml`). The scheduler registers `data-backup-daily`
   (05:00 Asia/Kolkata); the worker starts the `backups` queue (`DATA_BACKUP_CONCURRENCY`, default 4).
4. IAM for the app role on the bucket: `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject` and
   `s3:PutObjectTagging` (for the retention tag).
5. Apply the lifecycle backstop once (needs `s3:GetLifecycleConfiguration` and
   `s3:PutLifecycleConfiguration`; keeps any rules not starting with `swarna-`):
   ```
   node scripts/apply-s3-backup-lifecycle.js           # dry run, prints the config
   node scripts/apply-s3-backup-lifecycle.js --apply
   ```
6. The admin app is a static SPA on S3 + CloudFront: make sure `/backup/<code>` falls back to
   `index.html` (CloudFront custom error response for 403/404 → `/index.html`, 200), as for other
   deep links.
7. The 2:30 AM `export-artifact-cleanup` maintenance job (same scheduler registration) deletes backup
   files past their keep period. It runs in the worker, not on Vercel's `queue-tick` cron.
8. Check it end to end after deploy: Settings → Data backup → "Send a backup now" should arrive within
   a few minutes. If it doesn't, the run in Settings shows the error (for example a missing
   `BACKUP_PAGE_BASE_URL` on the worker). `tests/data-backup-flow.test.js` covers the whole chain.
9. Email volume: at a few hundred jewellers any SMTP works. Beyond that, use Amazon SES (or similar)
   through the same `SMTP_*` settings; no code change is needed.

## API

Admin (signed in):
- `GET /admin/settings/data-backup`: settings, `emailReady`, last 10 backups
- `PUT /admin/settings/data-backup` `{ enabled, recipients[], frequency }`
- `POST /admin/settings/data-backup/run-now`
- `GET /admin/settings/data-backup/runs`
- `POST /admin/settings/data-backup/runs/:runId/download`: signed URL
- `POST /admin/settings/data-backup/runs/:runId/revoke-link`

Public (rate limited, no sign-in):
- `GET /public/backups/:code`: page details (no ids, keys or email addresses)
- `POST /public/backups/:code/download`: fresh signed URL, logged
