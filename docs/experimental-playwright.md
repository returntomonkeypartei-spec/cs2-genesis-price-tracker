# Experimental Playwright Fetcher (feat/fetch-playwright)

**Status**: EXPERIMENTAL. Do not merge to main without a safety review.

## Why This Variant

The main branch's direct `fetch()` loop sends HTTP requests with a custom
`User-Agent` header and NO cookies from a GitHub Actions datacenter runner.
Steam's rate limiter treats that traffic pattern as suspicious and responds
with HTTP 429s at a rate that leaves a significant fraction of requests stuck.
A typical main run against real Steam fetches only ~160–170 of the 170 expected
names (all 5 wears × 2 variants per skin) due to throttling.

Steam's Community Market is public and keyless, but it is not designed for
automated bulk queries. To avoid being treated as abuse, the fetcher must look
more like a human browsing the same page in sequence. This variant uses a
Playwright headless Chromium instance to navigate a single tab URLs in order,
carrying Steam cookies and the default Chrome user agent across all 170
requests. That traffic shape is supposed to be more lenient with 429s.

## Design Decisions

- **One browser context, one page**: cookies are persistent across all requests.
  The same browser that first visits `market/priceoverview/` implicitly logs in
  to Steam (derived) and sends its session state forward to every subsequent
  navigation, emulating chronic market page visitors.
- **page.goto() for every request**: Chromium renders the JSON as plain text,
  and the resulting `json()` extraction is equivalent to parsing a direct HTTP
  response. This is chosen because it is more similar to observed human browsing
  behavior than the low-level HTTP context that skips rendering.
- **Same backoff semantics**: the shared adaptive 429 backoff from the main
  fetcher is retained. On each 429 the pause doubles (capped), and successes
  relax the pacing x0.9. The base delay defaults to a human-like range
  (800–2000 ms random jitter) but is configurable via `REQUEST_DELAY_MS`.
- **Same data contract**: output schema is indistinguishable from main:
  - `data/prices.json`: fetched_at, source, currency, volume/stale notes, prices[]
    with per-skin lowest_ask, wears[], st_lowest_ask, st_wears[], etc.
  - `data/history.json`: hourly snapshots, 30-day window, appended as run finishes.
  - Same abort guards: >30% unresolved → abort; any skin with zero lowest passwords
    → abort; >25% StatTrak-missing → abort. Those would leave the site broken.
- **Same stale carry-forward**: transient failures (429s/timeout) are carried
  forward from the previous prices.json with a `stale_at` timestamp, so the
  site renders fading cells while we retry. Market-false N/A responses are not
  carried because they represent the real absence of listings (e.g. rare low-
  liquidity wear not selling at all), and those should truly show holes.

## Trade-offs vs Main Fetcher

### Pros

- **Expected leniency on 429s**: by looking like a human, this variant should
  encounter fewer persistent stalls. Anecdotally, main would burn many minutes
  retrying 429s; if this variant tolerates them gracefully (backoff), the whole
  run finishes faster, even if we need more time for real navigation.

- **Simpler retry logic**: one sequential stream instead of a fixed 2-worker pool.
  No race conditions or cross-worker sharedDelay coordination, which reduces
  the surface for unpredictable pacing from Steam.

- **More robust to geographical edge cases**: real Steam regions occasionally
  throttle differently; a browser is just an "ordinary user" from Steam's point
  of view.

### Cons

- **Slower on any given request**: each HEAD page request needs two network hops
  (browser process → Chrome → Steam). The main fetcher is a single HTTP GET.
  Even with human-like jitter, this adds latency.

- **Higher CI cost**: the workflow must run `npx playwright install chromium` on
  every step (adds ~1–2 minutes of download time, plus disk space). The
  installed binaries are not tracked in the repo; CI re-installs each run.

- **One tonality-bound environment**: if the Playwright install fails for any
  reason, the whole pipeline dies with a clear error message ("could not launch
  headless Chromium").

- **Throttling is not guaranteed**: Steam's server-side heuristics are opaque.
  This variant might still be throttled if GitHub's runner network has unique
  signatures, or if Playwright's Chrome_HEADLESS_SHELL binary looks like the
  test runner.

## How to Evaluate This Branch

1. **Dispatch a run**: go to the Actions tab on this branch and click "Run workflow".
2. **Compare against main**:
   - Main branch benchmarks in `AGENTS.md`: average ~8.5 minutes per run, ~160–170 of
     170 names priced due to throttling, typically ~131 HTTP 429s per run.
   - Look at this branch's workflow run duration: if it's ~10–15 minutes and
     >95% of names hit successfully, the Playwright approach is faster despite
     the per-request overhead.
   - Examine the "rate-limits" counter in the log: high rate-limits = still
     getting throttled.
3. **Check logic from logs**:
   - `queried X names -> Y priced, Z not on market, U unresolved, ...`
   - If `U` is small (<X*0.30), it's fine; if `U` climbs, you're blocked.
   - `carried Names` count indicates how much stale carry-forward happened.
4. **Validate data integrity**:
   - Open `data/prices.json` in this branch and compare against the previous commit.
   - All skin prices should be present; StatTrak cells may be missing if there
     are truly no ST listings.
   - Check `stale_note` fields for carries; they increase if rate-limit storms
     or network glitches happened.

## What This Can and Cannot Test Offline

The `/tmp/fetch_variant_playwright/` test harness spins up a local HTTP mock on
port 18321 (port 18321 reused from the general fetcher test). It:

- **Proves JSON parsing** works correctly (money/volume parsing, expiry/stale fields).
- **Proves merge logic** (loadPrevPrices → carry unresolved, etc.).
- **Proves history thinning** (hourly snapshot dedup, 30-day roll-off).
- **Proves abort guards** (unresolved >30%, lowest prices missing, >25% ST-missing).

**What it CANNOT prove**:

- Real-browser behavior against Steam (HEAD requests, cookies, user agent).
- Reliability under actual 429 throttling (the mock returns 200 for everyone).
- Whether this approach is faster or slower at scale that depends on server-side
  rate-limit heuristics that we do not see in a mock.

The actual test harness assertions:

1. Run 1 with a clean complete mock → prices.json has no `stale_at` fields, all
   prices populated.
2. Run 2 with a name listed in `/tmp/fetcher_test/fail.json` → that name carries
   forward from the previous run with `stale_at` = first run's `fetched_at`; other
   healthy names remain fresh.
3. Run 3 with same fail.json → `stale_at` stays the OLDEST (first run), not
   increasing each time we see the name as missing.

This proves the logic side, not the transport side.

## Warnings

- **NEVER run against real Steam locally** on this branch. The test harness's mock
  returns deterministic prices, not the actual market; those are for offline
  logic verification only. The run_tests target from `AGENTS.md` prohibits fetching
  against real data from this machine.
- **No local browser track**: Playwright binaries live in `~/.cache/ms-playwright`
  for testing purposes. CI runs `npx playwright install chromium` fresh each run,
  and `node_modules/` is tracked via `.gitignore`, so the repo stays small.
- **Merge to main**: if you decide to merge this branch, you MUST:
  - Restore the `schedule:` cron block (e.g. `"*/10 * * * *"`) in
    `.github/workflows/fetch-prices.yml`.
  - Re-add the `"Publish site"` step that POSTs to the deploy-pages workflow.
  - Remove the explanatory comment block and update `AGENTS.md` to document the
    new runtime (~11–14 min including Playwright install).
  - The main branch already has a proper schedule, so this branch does not
    need a schedule, but when merged back you risk deleting the schedule if
    you only preserve this file verbatim.
- **HTTPS in repo**: do NOT hardcode any PAT, cookie, or local-is-ness constant in
  `fetch_prices_playwright.js`. The fetcher uses the public Steam endpoint only.

## References

- `scripts/fetch_prices_playwright.js`: the experimental fetcher written for this branch.
- `scripts/fetch_prices.js`: canonical main fetcher (DO NOT modify in worktree).
- `AGENTS.md`: run benchmarks and prohibitions.
- `/tmp/fetcher_test/server.js`: the HTTP mock used for offline tests (port 18321).
