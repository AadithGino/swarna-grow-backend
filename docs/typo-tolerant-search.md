# Typo-tolerant search (⌘K and the Customers list)

Search now behaves like a search engine:

| Typed | Finds |
|---|---|
| `anjli`, `anjaly`, `angali`, `ajnali` | Anjali Nair (missing / wrong / swapped letters) |
| `shridevi`, `sridevi` | Sreedevi B (sounds the same) |
| `mohammad`, `muhamad` | Muhammed G |
| `nair anjali`, `anjalinair` | Anjali Nair (any word order, no space) |
| `jali` | Anjali Nair (middle of a name) |
| `98470 12345`, `12345` | the customer with that phone number |
| `cus10482` | CUS-10482 |
| `enr24074`, `24074`, `ENR-24047` | ENR-24074 (dashes ignored; one wrong or swapped character allowed) |
| `rcp26090184` | RCP-2609-0184 |

Results are ranked: exact word, then word start, then same sound, then small spelling mistakes.
When the text had a mistake, ⌘K shows "Showing results for <closest name>".
Unrelated names stay out (searching "madhu" does not bring up Muhammed).

## How it works

- `src/lib/fuzzy-search.js`: normalising, a sound key tuned for Indian names in English
  (Sh/S, Th/T, Ph/F, W/V, C/K/Q, vowels dropped), Damerau-Levenshtein distance, ranking, and
  separator-insensitive reference-number patterns.
- Each customer stores `searchKeys` (words, sound keys, phone and number digits), kept up to date
  by model hooks on create, save, update and bulk insert. Indexed with `{ tenantId, searchKeys }`.
- `GET /admin/search` finds up to 300 loose candidates in the jeweller's (or branch's) customers,
  scores them in memory and returns the best. The response may include `suggestion`.
- `GET /admin/customers?q=` uses the same matching, then pages and sorts as before.
- Customers without keys yet are still found by the old prefix match, so search works before the backfill.

## Deploy steps

```
node --env-file=.env scripts/sync-indexes.js --dry-run
node --env-file=.env scripts/sync-indexes.js --apply
node --env-file=.env scripts/backfill-customer-search-keys.js --dry-run
node --env-file=.env scripts/backfill-customer-search-keys.js --apply
```
The backfill is safe to rerun; it only touches customers without keys (`--all` rebuilds everyone).
