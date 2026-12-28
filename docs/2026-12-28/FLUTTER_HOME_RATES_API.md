# Home screen rates: one API for every gold and silver rate

**Audience:** Flutter customer app developers
**Backend:** `swarnagrow-backend`, branch `remediation/phase-1-isolation`
**Route:** `GET /api/v1/app/home/rates`

One call returns every rate the customer app shows on the home screen:

- the scheme gold rate (22K, used for savings schemes)
- the shop gold rates (18K, 22K, 24K, used to price gold jewellery)
- the shop silver rates (925, 999, used to price silver jewellery)
- the digital gold and digital silver buy and sell rates

These are four separate rate boards. A 22K scheme rate, a 22K shop rate and the digital gold rate are different numbers, so show them in separate sections and never reuse one in place of another.

The older calls still work and are unchanged: `GET /app/gold-rate/current`, `GET /app/gold-rate/history` and `GET /app/digital-metals/rates`. Use the new call for the home screen.

## Request

```http
GET /api/v1/app/home/rates
Authorization: Bearer <customer access token>
```

- A customer access token is required. The call works before the customer enrols in a scheme or opens a digital metals wallet.
- There are no query parameters or request body.
- No idempotency key is needed.

## Response

Success uses the standard envelope. Every price is an integer in **paise per gram** (₹1 = 100 paise). Dates are ISO 8601 UTC strings.

```json
{
  "success": true,
  "data": {
    "asOf": "2026-12-28T14:30:00.000Z",
    "schemeGoldRate": {
      "purity": "22K",
      "effectiveDate": "2026-12-28",
      "ratePerGramPaise": 715000,
      "ratePerGramDisplay": "₹7,150.00"
    },
    "storefrontGoldRates": [
      { "purity": "18K", "ratePerGramPaise": 590000, "effectiveAt": "2026-12-28T04:00:00.000Z" },
      { "purity": "22K", "ratePerGramPaise": 718000, "effectiveAt": "2026-12-28T04:00:00.000Z" },
      { "purity": "24K", "ratePerGramPaise": 783000, "effectiveAt": "2026-12-28T04:00:00.000Z" }
    ],
    "storefrontSilverRates": [
      { "purity": "925", "ratePerGramPaise": 11000, "effectiveAt": "2026-12-28T04:00:00.000Z", "status": "OK" },
      { "purity": "999", "ratePerGramPaise": 12500, "effectiveAt": "2026-12-28T04:00:00.000Z", "status": "OK" }
    ],
    "digitalMetalRates": [
      {
        "metal": "GOLD",
        "finenessPpm": 999000,
        "buyRatePerGramPaise": 790000,
        "sellRatePerGramPaise": 775000,
        "effectiveAt": "2026-12-28T09:15:00.000Z",
        "status": "OK"
      },
      {
        "metal": "SILVER",
        "finenessPpm": 999000,
        "buyRatePerGramPaise": 12800,
        "sellRatePerGramPaise": 12100,
        "effectiveAt": "2026-12-28T09:15:00.000Z",
        "status": "OK"
      }
    ]
  }
}
```

The numbers above are examples only.

## Fields

| Field | Type | Meaning |
|---|---|---|
| `asOf` | string | The time the server used to pick the current rates. |
| `schemeGoldRate` | object or `null` | Today's scheme rate for the customer's branch, falling back to the tenant-wide rate. `effectiveDate` is a calendar date (`YYYY-MM-DD`, India time), not a timestamp. `null` when the jeweller has switched savings schemes off, or today's rate has not been published. |
| `storefrontGoldRates` | array | Always the three purities `18K`, `22K`, `24K`, in that order. `[]` when the jeweller's online store is not active for customers. |
| `storefrontSilverRates` | array | Always the two grades `925` and `999`, in that order. `[]` when the online store is not active **or** the jeweller has not turned on silver sales. |
| `digitalMetalRates` | array | Digital gold and digital silver, both 999 (`finenessPpm: 999000`). Buy is the price the customer pays; sell is the price the customer receives. `[]` when digital metals are not available for this jeweller. |

### Storefront gold row

| Field | Meaning |
|---|---|
| `purity` | `18K`, `22K` or `24K` |
| `ratePerGramPaise` | Price per gram in paise, or `null` when no rate is effective yet |
| `effectiveAt` | When that rate took effect, or `null` |

Gold rows have no `status` field. A gold rate older than 7 days is still returned here, but the product price will not compute (see "Pricing" below).

### Storefront silver row

| Field | Meaning |
|---|---|
| `purity` | `925` or `999` |
| `ratePerGramPaise` | Price per gram in paise when `status` is `OK`; otherwise `null` |
| `effectiveAt` | When the latest rate took effect, or `null` when none exists |
| `status` | `OK`, `STALE_RATE` or `RATE_UNAVAILABLE` (see table below) |

### Status values

| `status` | Meaning | What the app should show |
|---|---|---|
| `OK` | A current rate is published. | The price. |
| `STALE_RATE` | The latest rate is older than the allowed age (7 days for shop silver; the jeweller's own setting for digital metals). | "Rate updating" or similar. Do not show the old price. |
| `RATE_UNAVAILABLE` | No rate has been published for this purity or metal. | Hide the row or show "Not available". |

When `status` is not `OK`, every price on that row is `null`.

## Empty and null cases

| Situation | Result |
|---|---|
| Savings schemes switched off, or no scheme rate today | `schemeGoldRate: null` |
| Online store not active | `storefrontGoldRates: []` and `storefrontSilverRates: []` |
| Online store active, silver sales off | `storefrontSilverRates: []`; gold rows still returned |
| Digital metals not on the plan or switched off | `digitalMetalRates: []` |

An empty array means "this section does not apply to this jeweller", so hide the section. A row with `status` other than `OK` means the section applies but the price is not usable right now.

## Errors

| HTTP | Code | When |
|---|---|---|
| 401 | `UNAUTHENTICATED` | Token missing, expired or not a customer token. Refresh the token and retry once. |
| 403 | Subscription or tenant errors | The jeweller's subscription is not active. Show the message from the response. |

The call itself does not fail when a rate is missing; the missing rate comes back as `null` or a non-`OK` status.

## How to use the rates in the app

- **Display only.** Product prices, quotes, bookings and digital metal orders are always priced by the server. Never calculate a jewellery or metal price in the app from these rates.
- **Product prices come with the product.** `GET /app/shop/products` and `GET /app/shop/products/{idOrSlug}` already include the server-computed `pricing` block.
- **Pricing blockers.** A rate-based product whose rate is missing or older than 7 days comes back with `pricing.computable: false` and a blocker such as `GOLD_RATE_STALE` or `SILVER_RATE_STALE`. Show "Price on request" rather than a number.
- **Refresh.** Call again when the home screen opens, on pull-to-refresh, and when the app returns to the foreground. Rates can change at any time of day.

## Related docs

- Silver jewellery changes for the app: [`FLUTTER_SILVER_JEWELLERY_CHANGES.md`](./FLUTTER_SILVER_JEWELLERY_CHANGES.md)
- Digital metals rates and flows: [`DIGITAL_METALS_API_CONTRACT.md`](../DIGITAL_METALS_API_CONTRACT.md)
- Customer contract: [`API_CONTRACT_CUSTOMER.md`](../API_CONTRACT_CUSTOMER.md)
