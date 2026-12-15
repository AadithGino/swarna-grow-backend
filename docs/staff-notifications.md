# Staff notifications (admin bell + live alerts)

Staff in the jeweller admin get a bell with alerts for:

| Alert | Raised when | Who sees it (permission) | Opens |
|---|---|---|---|
| New support ticket | A customer raises a ticket in the app | `grievance.read` | `/support?ticket=<id>` |
| Customer replied | A customer replies on a ticket | `grievance.read` | `/support?ticket=<id>` |
| Online payment received | A gateway (PhonePe) instalment payment succeeds | `payment.read` | `/collections?q=<receipt>` |
| Store order paid | An online store order is paid online (not counter) | `ecommerce.read` | `/ecommerce/orders/<id>` |
| KYC submitted | A customer submits KYC in the app | `customer.kyc` | `/customers/<id>` |
| Redemption requested | A customer requests a redemption in the app | `redemption.read` | `/maturity?view=queue` |
| Cash handover to accept | Staff submit a cash handover | `cash.handover.accept` | `/cash-control` |
| Digital metal purchase | An online digital-metal purchase is credited. Cash taken at the counter is not alerted | `digital-metals.read` | `/digital-metals/purchases` |
| Digital metal sell | A customer places a sell from the app. Counter sells and cash payouts are not alerted | `digital-metals.read` | `/digital-metals/sells` |
| Wallet redemption | A customer asks to redeem gold from their wallet | `digital-metals.read` | `/digital-metals/redemption/orders` |
| Redemption charge paid | The making charge on a wallet redemption is paid online | `digital-metals.read` | `/digital-metals/redemption/orders` |
| Gold lease started | A customer starts a gold lease in the app. A lease created by staff is not alerted | `gold-lease.read` | `/digital-metals/leases` |
| Aira sell quote | A visitor sends a sell quote on the Aira Gold website | `customer.read` | `/sell-quotes` |

Branch-scoped roles only see alerts for their own branch (or alerts that have no branch).
Read state is per staff member. Alerts are kept for 60 days and then removed automatically.

## How it works

- `src/services/staff-notifications/staff-alerts.js` holds one function per alert. Each is called
  after the business transaction commits and never throws, so an alert problem can't fail a payment
  or a ticket.
- `notifyStaff()` saves a `StaffNotification` row (a `dedupeKey` stops duplicates, for example
  when a PhonePe webhook and the status poll both finalise the same payment), then publishes it on
  the Redis channel `sg:staff-notify`.
- Every API process subscribes to that channel and pushes the alert to staff connected to the
  `/staff` Socket.IO namespace (same server and `/realtime` path as the customer socket), after
  checking that staff member's permission and branch. Workers can raise alerts too, because
  delivery goes through Redis.
- Without Redis, the alert is delivered only to sockets on the same process; the admin also polls
  every 60 seconds whenever its socket is down, so nothing is lost.

## API

- `GET /api/v1/admin/notifications?cursor=&limit=` → `{ data: [...], meta: { unread, nextCursor } }`
- `POST /api/v1/admin/notifications/:notificationId/read`
- `POST /api/v1/admin/notifications/read-all`

Socket: connect to `/staff` with `auth: { token: <staff access token> }`; the event is
`notification.new`. Customer tokens and revoked sessions are rejected.

## Deploy steps

1. Deploy the backend as usual.
2. Create the new indexes (including the 60-day TTL):
   ```
   node --env-file=.env scripts/sync-indexes.js --dry-run
   node --env-file=.env scripts/sync-indexes.js --apply
   ```
3. If a load balancer or CloudFront sits in front of the API, make sure WebSocket upgrades are
   allowed on `/realtime` (they already are if the customer app's live updates work).
