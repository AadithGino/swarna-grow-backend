# Rate-based silver catalog

Enable **Allow rate-based silver sales** under **Settings → Online store** to expose published silver items to customers. The switch defaults off for each tenant. Staff can publish rates and prepare products before enabling it. Pausing silver hides those products and blocks new silver checkouts and bookings. Existing orders and bookings continue through their payment and servicing flows.

## Store rate setup

- In **Online store → Store rates → Silver**, publish the INR sell price per gram for **925** and **999** separately. An effective rate applies to eligible products at read time. The previous rate applies until a scheduled replacement is effective, provided it is within the seven-day pricing window.
- Choose **Silver rate** in the product form. Enter its grade, net silver weight excluding other materials, making charges, and the store’s approved product tax classification. Publish after reviewing the product price. Gold and fixed-price products use their existing settings.
- Manual and scheduled rates are supported. Enable automatic silver publication only after a provider’s grade, per-gram unit and tax basis can be verified. Existing gold auto-rate settings are independent.

## API

The following routes are relative to `/api/v1`.

| Method | Path | Purpose |
|---|---|---|
| POST | `/admin/ecommerce/silver-rates` | Publish a silver rate. Requires store write permission and an idempotency key. |
| GET | `/admin/ecommerce/silver-rates/current` | Read the effective rate for both grades. |
| GET | `/admin/ecommerce/silver-rates/history` | Read rate history. Accepts `purity`, `limit`, and cursor. |
| GET | `/app/home/rates` | Read `storefrontSilverRates` together with scheme, storefront gold and digital rates. |

The following request publishes a rate immediately.

```json
{
  "purity": "925",
  "ratePerGramPaise": 11000,
  "effectiveTiming": "NOW"
}
```

For scheduled publication send `effectiveTiming: "SCHEDULED"` and an ISO UTC `effectiveAt`. An optional `notification: { "enabled": true }` uses the same message permissions and scheduling as gold. For silver products send `priceMode: "SILVER_RATE_BASED"`, `silverPurity`, and `silverWeightMg`. The existing making charge enum `PERCENT_OF_GOLD` applies the percentage to the priced silver value for these products. Product price previews have a `pricing.silver` block with weight, grade, rate and silver value. For checkout, a superseded silver quote returns `SILVER_RATE_CHANGED` and the customer must obtain a new quote.

Customer home silver rates return `OK`, `STALE_RATE` or `RATE_UNAVAILABLE`. Prices are null for stale or unavailable rates. The list is empty when the tenant’s online store or silver sales are off. Both storefront grades are independent of digital silver and scheme rates.

## Rollout verification

Deploy the backend and compatible tenant-admin/customer web source before enabling silver. Use a pilot tenant to verify current rates, catalog estimates, a mixed cart, quotes before and after a rate publication, booking billing, and invoice and refund flows. Eligible cash-value scheme balances follow existing product and category settings. Gold-weight balances apply to eligible gold lines.
