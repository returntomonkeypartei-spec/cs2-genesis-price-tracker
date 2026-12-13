# Experimental HTML Extraction

`scripts/fetch_prices_html.js` is an alternative fetcher for the Genesis price
DB. It scrapes the Steam Community Market **search** pages instead of calling
the JSON `priceoverview` endpoint that `scripts/fetch_prices.js` uses.

## Rationale

Steam applies **separate rate-limit buckets** to HTML page loads and to API
endpoints. When the JSON endpoint is being 429'd (the main fetcher's typical
failure mode — ~130 rate-limits per normal run), the search pages can still go
through. An HTTP 429 *or* a Steam rate-limit page body ("Rate Exceeded.")
is treated as a 429 and triggers the same adaptive backoff as the main
fetcher.

### Cost

- **~2× request volume per item compared with a JSON poll** in practice: a
  full HTML results page (several hundred KB) instead of a small JSON body.
- Per-field DOM parsing instead of a flat JSON object.
- The 2-worker pool, adaptive backoff (350 ms base → 2 500 ms cap), retry
  rounds and 30-min budget are kept identical to the main fetcher, so a run
  of the same item count (17 skins × 5 wears × 2 = 170 requests) should land
  near the main fetcher's ~8.5-minute benchmark — heavier pages could push it
  above that; that is the main thing to watch on the first real run.

## Exact search URL shape

One request per `(skin, wear)` for the normal variant, and one more with the
StatTrak filter for the `StatTrak™` variant (170 total):

```
https://steamcommunity.com/market/search
  ?query=<skin base name>
  &appid=730
  &showmarket=1
  &currency=<STEAM_CURRENCY>          # default 3 (EUR)
  &category_730_Exterior[]=<wear tag> # wear filter, see below
  &sort_column=price&sort_dir=asc     # lowest listing first
  [&stattrak=1]                      # StatTrak variant only
```

Wear → tag filter (in best-condition-first order):

| Wear           | Tag filter               |
| -------------- | ------------------------ |
| Factory New    | `tag_WearCategory0`      |
| Minimal Wear   | `tag_WearCategory1`      |
| Field-Tested   | `tag_WearCategory2`      |
| Well-Worn      | `tag_WearCategory3`      |
| Battle-Scarred | `tag_WearCategory4`      |

Rows are parsed with cheerio. Real Steam market pages use the inventory-style
listing classes: result rows (`tr` inside `#market_search_result_table` /
`table.market_listing_table`), item name (`.market_listing_name`), price
nested in a `.market_listing_price_with_fee` wrapper (inner
`.market_list_price` / `.market_listing_price`, plus a `(.market_listing_fee)`
annotation). A few known legacy/alternate class names
(`.market_listing_row`, `.market_search_result_row`, `tr.market_row`,
`.market_item_name`, `.market_listing_item_name`, `.normal_price`) are kept as
fallbacks so one side's class rename does not silently break parsing. A price
is only
accepted when the row's name **matches the expected market hash name
exactly** (`base (Wear)` or `StatTrak™ base (Wear)`) — a query leaking to a
neighbouring item must never put somebody else's price in our cell; in that
case the cell stays N/A.

## Fields: available vs nullified

Output stays field-compatible with the main fetcher's `data/prices.json`
(additive-only; `index.html` consumes it unchanged):

- **Available**: `lowest_ask` / `lowest_ask_cents` / `lowest_ask_wear` and
  the `st_*` counterparts — the lowest listed sell-order price across the
  result rows per wear. `volume_24h` / `st_volume_24h` are filled **only**
  where the row actually renders a 24h sold counter
  (`.market_listing_volume_24h`); the active-listings count on a search row is
  *not* 24h volume and is deliberately not mapped to it.
- **Nullified**: `median_price` and `lowest_ask_median` /
  `st_lowest_ask_median` are always `null` — the search pages do not expose
  the 24h median sale price that `priceoverview` reports. No estimate is
  ever invented; the top-level `median_note` in the JSON documents this.
- **Stale carry-forward** works identically to the main fetcher: transient
  failures (429/timeout) carry the previous DB value forward with
  `stale_at` = the oldest timestamp; names the search answered "no results"
  for are market state, stay N/A and are never carried as stale.

## Success criteria vs the main-branch benchmark

Per AGENTS.md the main fetcher's healthy-run benchmark is **~8.5 minutes,
160–170 of 170 names priced** (the few unpriced names are genuinely
out-of-market, not failures). The HTML variant passes when:

1. A full real run (all 17 skins, both variants) finishes within roughly the
   same ~8.5 min budget (heavier pages may need a slightly slower pacing —
   compare total request count and 429 count against a concurrent main run).
2. ≥ ~160 of 170 names are priced on live market (same tolerance as main).
3. Abort guards behave identically: >30 % unresolved → exit 1; any skin with
   zero lowest ask → exit 1; >25 % ST-missing → exit 1 (the workflow must
   fail, never commit a broken DB).
4. The committed `data/prices.json` keeps the main-compatible schema and
   `index.html` renders it without changes.

## How to evaluate (offline)

Real Steam is never touched from a local machine (AGENTS.md). The offline
harness lives in `/tmp/fetch_variant_html/` (not committed): a mock
`http` server serving fake search-result pages with deterministic prices,
driven by a per-item "mood" file (`rate` = rate-limit page, `empty` = no
results, `code=429` = real HTTP 429).

```sh
node /tmp/fetch_variant_html/mock_http_server.js &   # 127.0.0.1:12800
node /tmp/fetch_variant_html/test_harness.js
```

The harness runs the fetcher with `MOCK_BASE=http://127.0.0.1:12800` and
`TEST_SKINS="M4A4 | Full Throttle,AK-47 | The Oligarch"` and asserts:
(a) `prices.json` has the main-compatible schema with the mock prices, ST
column = 2.4×, `median_price` null, no leakage from the mock's decoy row;
(b) a second run with one name's page 429-ing carries that value forward
with `stale_at` = the first run's `fetched_at`; (c) an empty-results page
yields N/A (null) that is **not** carried as stale.

On the branch itself the experimental workflow is `workflow_dispatch`-only:
run it a few times from the Actions tab, then compare its 429 count, runtime
and priced-name count against the main branch's. The real-unknown that the
mock cannot cover is Steam's actual current search-page markup — the
selectors are deliberately lenient across known class names, but a markup
drift that removes the price or name cells shows up as "missing" and the
abort guard (>30 % unresolved → exit 1) fails the workflow rather than
committing a half-empty DB.
