# Silver jewellery: what the Flutter customer app needs to change

**Audience:** Flutter customer app developers
**Backend:** `swarnagrow-backend`, branch `remediation/phase-1-isolation`

Jewellers can now sell silver jewellery priced from a published silver rate, the same way gold jewellery is priced from a gold rate. Silver sales are switched on per jeweller and are **off by default**. When a jeweller has silver sales off, nothing changes for the app: no silver products and no silver rates come back.

This document lists every place the app must change. It covers shop silver jewellery only. Digital silver (buying and selling silver in a wallet) already existed and is unchanged.

## 1. What changed, in short

| Area | Change |
|---|---|
| Product model | New price mode `SILVER_RATE_BASED`, with `silverPurity` and `silverWeightMg` |
| Product price | Silver products carry a `pricing.silver` block instead of `pricing.gold` |
| Rates | New combined rates call includes shop silver rates for 925 and 999 |
| Catalog | Silver products appear in the normal catalog only while the jeweller has silver sales on |
| Cart and checkout | Same flow; two new re-quote codes, `SILVER_RATE_CHANGED` and `SILVER_RATE_STALE` |
| Bookings | A silver booking locks the silver rate; `bookedRate.metal` is `SILVER` |
| Scheme purchase | Gold-weight scheme balances pay only for 22K gold items, never silver |
| Push notifications | Silver rate updates use the existing shop rate notification |

## 2. Product model

Catalog and product detail responses (`GET /app/shop/products`, `GET /app/shop/products/{idOrSlug}`) now include silver products.

`priceMode` has three values:

| `priceMode` | Meaning | Fields to read |
|---|---|---|
| `FIXED` | Fixed all-inclusive price | `fixedPricing` |
| `GOLD_RATE_BASED` | Priced from the gold rate | `purity` (`18K`, `22K`, `24K`), `goldWeightMg` |
| `SILVER_RATE_BASED` | Priced from the silver rate | `silverPurity` (`925`, `999`), `silverWeightMg` |

Silver fields are present **only** on silver products. On a silver product, `purity` is `null` and `goldWeightMg` is `0`, so do not read them.

Weights stay in milligrams: `silverWeightMg: 25000` is 25 g. The weight is the net silver weight.

Example silver product (shortened):

```json
{
  "id": "eprd_01SILVER",
  "name": "Silver Anklet",
  "priceMode": "SILVER_RATE_BASED",
  "purity": null,
  "goldWeightMg": 0,
  "silverPurity": "925",
  "silverWeightMg": 25000,
  "makingChargeMode": "PERCENT_OF_GOLD",
  "makingCharge": { "basisPoints": 1200 },
  "pricing": {
    "priceMode": "SILVER_RATE_BASED",
    "computable": true,
    "silver": {
      "weightMg": 25000,
      "purity": "925",
      "ratePerGramPaise": 11000,
      "rateId": "esvr_01",
      "rateVersion": 1,
      "effectiveAt": "2026-12-28T04:00:00.000Z",
      "silverValuePaise": 275000,
      "silverValue": { "amountPaise": 275000, "amountDisplay": "₹2,750.00" },
      "ratePerGram": { "amountPaise": 11000, "amountDisplay": "₹110.00" }
    },
    "making": { "mode": "PERCENT_OF_GOLD", "afterOfferPaise": 33000 },
    "displayTotalPaise": 317240,
    "displayTotal": { "amountPaise": 317240, "amountDisplay": "₹3,172.40" }
  }
}
```

Numbers are examples only.

**App changes**

- Make the price mode parser accept `SILVER_RATE_BASED`. An unknown mode must not crash the catalog; treat it as "price on request".
- Add nullable `silverPurity` and `silverWeightMg` to the product model.
- On product cards and detail, show the grade and weight from `silverPurity` and `silverWeightMg` when the mode is `SILVER_RATE_BASED`.
- Show the label as "925 silver" or "999 silver", not in karats.

## 3. Product pricing block

The server still computes every price. The app only displays `pricing`.

| Product | Price breakdown lives in | Metal value field |
|---|---|---|
| Gold rate-based | `pricing.gold` | `goldValuePaise` / `goldValue` |
| Silver rate-based | `pricing.silver` | `silverValuePaise` / `silverValue` |
| Fixed price | neither (unchanged) | none |

A silver product has **no** `pricing.gold`. Code that assumes `pricing.gold` always exists will break on silver products. Choose the block from `priceMode`, or check which key is present.

Everything else in `pricing` is the same for gold and silver: `computable`, `blockers`, `making`, `stones`, `otherCharges`, `tax`, `preTaxSubtotal`, `displayTotal`, and `rateFreshness`.

- `makingChargeMode: "PERCENT_OF_GOLD"` on a silver product means a percentage of the **silver** value. The name stayed the same for compatibility. Label it "Making charges" in the UI.
- Making-charge offers work the same way as gold: they reduce making charges only.
- When `pricing.computable` is `false`, no price is shown. Silver blockers are `SILVER_RATE_MISSING`, `SILVER_RATE_STALE`, `SILVER_RATE_INVALID`, `SILVER_RATE_NOT_EFFECTIVE` and `WEIGHT_INVALID`. A silver rate older than 7 days is stale.

## 4. Rates on the home screen

Use the new call `GET /api/v1/app/home/rates`. Its `storefrontSilverRates` array holds 925 and 999 shop silver rates. Full details are in [`FLUTTER_HOME_RATES_API.md`](./FLUTTER_HOME_RATES_API.md).

- Show shop silver rates in their own section, separate from shop gold, the scheme gold rate, and digital silver.
- `storefrontSilverRates: []` means silver sales are off for this jeweller. Hide the section.
- A row with `status` other than `OK` has `ratePerGramPaise: null`. Show "Rate updating" rather than a price.

There is no separate flag for silver sales in `GET /app/shop/availability`. The app can tell silver is on when silver products appear in the catalog or `storefrontSilverRates` is not empty.

## 5. Catalog, cart and wishlist

- The catalog, search, category and featured lists return silver products only while silver sales are on. No new query parameter is needed.
- A silver product opened by link while silver sales are off returns **404**. Handle it like any removed product.
- If the jeweller turns silver sales off, requesting a quote with a silver item in the cart fails with `PRODUCT_NOT_AVAILABLE` ("A cart item is no longer available."). Refresh the cart and tell the customer the item is no longer available.
- A cart can mix fixed, gold and silver items. No change is needed to the cart request body.

## 6. Quotes and checkout

The quote flow is unchanged: `POST /app/shop/quotes`, then place the order with the quote. Quote lines for silver products are priced from the silver rate at quote time, and a quote is valid for 15 minutes.

When the order is placed, the server re-checks the quote. Two new blocker codes can come back, both with `requiresNewQuote: true`:

| Code | Meaning | App action |
|---|---|---|
| `SILVER_RATE_CHANGED` | A newer silver rate was published after the quote. | Request a new quote, show the new total, and ask the customer to confirm again. |
| `SILVER_RATE_STALE` | The silver rate is now older than 7 days. | Request a new quote. If it still fails, the item cannot be bought until the jeweller publishes a fresh rate. |

Handle these exactly like the existing `GOLD_RATE_CHANGED` and `GOLD_RATE_STALE`. Any code path that lists the gold codes must add the silver codes.

## 7. Bookings (advance booking)

Bookings use the same requests. On a silver product, the rate sent back as `acceptedRatePerGramPaise` is the silver rate from the booking quote.

- A silver booking locks the silver rate at booking time. The locked rate comes back in `bookedRate` with `metal: "SILVER"`, `purity` (`925` or `999`), and `ratePerGramPaise`. For gold bookings `metal` is absent, so treat a missing `metal` as `GOLD`.
- If the silver rate or price moved before the booking was confirmed, the server returns `409 BOOKING_QUOTE_CHANGED` with the new `current.ratePerGramPaise`, `current.estimateTotalPaise` and `current.advanceRequiredPaise`. Show the new quote and ask the customer to accept again. The message text may say "gold rate"; rely on the code, not the text.
- New silver bookings are refused while silver sales are off: `PRODUCT_NOT_AVAILABLE` with the message "New silver bookings are paused."
- Bookings placed before the jeweller switched a product to silver return `409 BOOKING_PRODUCT_CHANGED`. Show the message and direct the customer to the store.
- Existing silver bookings continue to completion even if silver sales are later turned off.

## 8. Paying with a savings scheme

When a customer applies a scheme balance to a shop purchase:

- **Cash-value schemes** apply to silver items that the jeweller has marked eligible, the same as gold.
- **Gold-weight schemes** pay only for eligible **22K gold** items. Silver items are never covered by a gold-weight balance, so the scheme preview shows them as payable in money.

Show the preview returned by the server; do not work out eligibility in the app.

## 9. Orders, invoices and returns

- Order, invoice and return flows are unchanged.
- Quote and order lines include `pricingSnapshot.estimate`. For a silver item that estimate has a `silver` block (grade, weight, rate, silver value) instead of `gold`. Use the same gold-or-silver choice as on the product page.
- Invoice PDFs are generated by the server.

## 10. Push notifications

When the jeweller publishes a silver rate and turns on the customer notification, customers receive the same shop rate notification used for gold:

- `messageType`: `ECOMMERCE_GOLD_RATE_UPDATED` (the name stays the same for silver)
- `deepLink`: `/shop`
- Title example: `925 shop silver rate updated`
- Body example: `Shop silver rate: ₹110.00/g for 925 silver. Making charges and applicable taxes are calculated separately.`

No new message type or deep link is needed. On receipt or tap, refresh the rates call and the catalog, because silver product prices have changed.

## 11. Testing checklist

Test against a jeweller with silver sales **on** and one with silver sales **off**.

1. Silver sales off: no silver products in the catalog, `storefrontSilverRates` is `[]`, and a saved silver product link shows "not found".
2. Silver sales on: 925 and 999 products show grade, weight and price; product detail shows the `pricing.silver` breakdown.
3. A mixed cart with fixed, gold and silver items quotes and checks out.
4. Publish a new silver rate while a quote is open, then place the order: the app gets `SILVER_RATE_CHANGED` and re-quotes.
5. A silver product whose rate is older than 7 days shows "price on request" and cannot be checked out.
6. Book a silver product with an advance; the booking shows the locked silver rate. Change the rate before confirming and check `BOOKING_QUOTE_CHANGED` is handled.
7. Apply a gold-weight scheme balance to a cart with silver items; silver items are not covered.
8. Receive a silver rate push, tap it, and confirm the app opens the shop with fresh prices.

## Related docs

- Combined rates API: [`FLUTTER_HOME_RATES_API.md`](./FLUTTER_HOME_RATES_API.md)
- Shop flows and payloads: [`FLUTTER_CUSTOMER_ECOMMERCE_AND_DIGITAL_METALS_INTEGRATION.md`](../FLUTTER_CUSTOMER_ECOMMERCE_AND_DIGITAL_METALS_INTEGRATION.md)
- Silver rate rules for the jeweller: [`ECOMMERCE_SILVER_RATES.md`](../ECOMMERCE_SILVER_RATES.md)
