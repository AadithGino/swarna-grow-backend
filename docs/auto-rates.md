# Automatic gold rates

Jewellers can switch on automatic rates for the **scheme** rate (22K), the **online store** rates, and **digital gold**. Everything is off until they opt in.

Two sources sit side by side:

- **AKGSMA board** — Kerala 22K and 18K. Still the default.
- **Nebula city rate** — add-on. The jeweller picks a city (default **Ernakulam**). Prices stored from Nebula are **before GST**. Nebula also publishes **24K**, which the store and digital gold can follow.

A rate staff enter by hand today always wins. Automatic updates start again the next day.

## How it runs

1. `auto-rates-sync` still runs every 10 minutes from 8:00 to 20:50 IST and applies AKGSMA for tenants that chose that source.
2. `nebula-rates-sync` runs every 10 minutes from 8:00 to 22:50 IST (`src/schedulers/repeatable-jobs.js`, handled in `src/workers/processors.js`). Run `npm run scheduler` once after a deploy so both jobs are registered.
3. Nebula live retail refreshes about every 10 minutes. One city fetch serves every tenant on that city (`src/services/nebula-metals.service.js`). Set `NEBULA_METALS_API_KEY` (and optionally `NEBULA_METALS_BASE_URL`) or Nebula stays off.
4. Each tenant chooses how often their own rate is rewritten: every 10 minutes, 30 minutes, hour, 6 hours, 12 hours, or once a day. The listen clock stays at 10 minutes; the apply clock is per tenant.
5. Nothing is written unless the reading is dated **today in India**, and not when the price moved more than 10% from the previous day.
6. For each opted-in, active, non-demo tenant (`src/services/auto-rates.service.js`):
   - **Scheme:** one tenant-wide `GoldRate` row for today with `source: "AKGSMA_AUTO"` or `"NEBULA_AUTO"`. Branch rates still win for their branch.
   - **Store:** one `EcommerceGoldRate` row per chosen purity. AKGSMA can fill 18K and 22K. Nebula can also fill 24K.
   - **Digital gold:** buy and sell from the chosen city's Nebula **24K** rate, with optional buy/sell margins. Sell cannot exceed buy. Silver stays manual.
7. Turning a section on applies today's rate straight away, so there is no wait for the next tick.
8. Nebula customer pushes go out at most once a day, and only when the jeweller opted in.

## Settings (`tenant.settings.autoRates`)

```
city: "Ernakulam"
scheme:    { enabled, notify, source: "AKGSMA" | "NEBULA", interval, adjustment }
ecommerce: { enabled, notify, source: "AKGSMA" | "NEBULA", interval, adjustment, purities }
digitalMetals: { enabled, interval, buyAdjustment, sellAdjustment }
adjustment: { type: "NONE" | "PERCENT" | "PER_GRAM", bps, paisePerGram }   // ±10% or ±₹1,000 per gram
interval: EVERY_10_MIN | EVERY_30_MIN | HOURLY | EVERY_6_HOURS | EVERY_12_HOURS | DAILY
```

AKGSMA store purities are `["18K", "22K"]`. Nebula store purities may also include `"24K"`.

`notify` is the customer push ("rate updated"). It is off by default.

## API

| Route | Permission |
|---|---|
| `GET /admin/gold-rate/auto`, `PUT /admin/gold-rate/auto` | `gold-rate.read` / `gold-rate.write` (tenant-level roles for PUT) |
| `GET /admin/ecommerce/gold-rates/auto`, `PUT /admin/ecommerce/gold-rates/auto` | `ecommerce.read` / `ecommerce.write` |
| `GET /admin/digital-metals/rates/auto`, `PUT /admin/digital-metals/rates/auto` | `digital-metals.read` / `digital-metals.rates.write` |

`GET` returns the settings, city list, AKGSMA and Nebula boards, a preview of the jeweller's rate, and the last automatic update. Rate lists and current-rate responses carry `sourceKind` (`MANUAL`, `AKGSMA_AUTO`, or `NEBULA_AUTO`) and `marketRatePerGramPaise` (the board price before the margin).
