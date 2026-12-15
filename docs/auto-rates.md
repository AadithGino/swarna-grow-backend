# Automatic rates from the AKGSMA board

Jewellers can switch on "Update from the AKGSMA board" for their **scheme** rate (22K) and their **online store** rates (18K, 22K). It is off for everyone until they opt in. Digital metals and 24K are not covered (the board does not publish them).

## How it runs

1. The `auto-rates-sync` scheduler job runs every 10 minutes from 8:00 to 20:50 IST (`src/schedulers/repeatable-jobs.js`, handled in `src/workers/processors.js`). Run `npm run scheduler` once after a deploy so the job is registered.
2. One fetch of the board serves every tenant (`refreshAkgsmaBoard`, which also keeps the daily history the Aira website uses).
3. Nothing is written unless the board is dated **today in India**, and not when the 22K price moved more than 10% from the previous day (treated as a misread).
4. For each opted-in, active, non-demo tenant (`src/services/auto-rates.service.js`):
   - **Scheme:** one tenant-wide `GoldRate` row for today with `source: "AKGSMA_AUTO"`. Branch rates still win for their branch.
   - **Store:** one `EcommerceGoldRate` row per chosen purity, effective now, `source: "AKGSMA_AUTO"`. Needs the ecommerce plan feature.
5. A rate staff entered today is never overwritten. If the board changes later the same day, a new automatic row is added; the same board adds nothing.
6. Turning a section on applies today's board straight away, so there is no wait for the next tick.

## Settings (`tenant.settings.autoRates`)

```
scheme:    { enabled, notify, adjustment }
ecommerce: { enabled, notify, adjustment, purities: ["18K", "22K"] }
adjustment: { type: "NONE" | "PERCENT" | "PER_GRAM", bps, paisePerGram }   // ±10% or ±₹1,000 per gram
```

`notify` is the customer push ("rate updated"). It is off by default and only sent when the jeweller opted in.

## API

| Route | Permission |
|---|---|
| `GET /admin/gold-rate/auto`, `PUT /admin/gold-rate/auto` | `gold-rate.read` / `gold-rate.write` (tenant-level roles for PUT) |
| `GET /admin/ecommerce/gold-rates/auto`, `PUT /admin/ecommerce/gold-rates/auto` | `ecommerce.read` / `ecommerce.write` |

`GET` returns the settings, today's board, a preview of the jeweller's rate, and the last automatic update. Rate lists and current-rate responses carry `sourceKind` (`MANUAL` or `AKGSMA_AUTO`) and `marketRatePerGramPaise` (the board price before the margin).

## Adding another source (for example 24K)

The board lives in `AiraGoldBoardReading` and is read through `boardRupeesFor(board, purity)` in `src/lib/auto-rates.js`. A 24K source needs a place to store its daily value, a branch in `boardRupeesFor`, and `"24K"` added to `AUTO_RATE_ECOMMERCE_PURITIES`.
