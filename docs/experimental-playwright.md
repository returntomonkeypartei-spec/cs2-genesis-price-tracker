# Playwright Fetcher — Design & History

**Status: PRODUCTION.** The workflow (`.github/workflows/fetch-prices.yml`)
runs `scripts/fetch_prices_playwright.js` — this document started out as a
design/evaluation note on the `feat/fetch-playwright` branch and is kept here
as the "why it looks the way it does" reference. `scripts/fetch_prices.js`
(bare HTTP, 2-worker pool) is the **fallback** transport; if Chromium fails to
install or launch on the runner, swap the fetch step back to it.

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
requests. That traffic shape is more lenient with 429s: measured on the runner,
a healthy sweep is ~194 requests with ~24 429s and **170/170 priced in ~9 min**,
whereas the same runner under the bare-HTTP fetcher took roughly 5× the 429s.

## Design Decisions

- **One browser context, one page**: cookies are persistent across all requests.
  The same browser that first visits `market/priceoverview/` implicitly logs in
  to Steam (derived) and sends its session state forward to every subsequent
  navigation, emulating chronic market page visitors.
- **page.goto() for every request**: Chromium renders the JSON as plain text,
  and the resulting `json()` extraction is equivalent to parsing a direct HTTP
  response. This is chosen because it is more similar to observed human browsing
  behavior than the low-level HTTP context that skips rendering.
- **Adaptive 429 backoff**: On each 429 the shared pause doubles (capped), and
  successes relax the pacing ×0.9. The base pause is a human-like 800–2000 ms
  random jitter by default, configurable via `REQUEST_DELAY_MS` / `MAX_DELAY_MS`
  (the backoff cap, 3000 ms).
- **Sweep budget + circuit breaker** (added 2026-12-15 after five consecutive
  red runs): the sweep is capped at `MAX_REQUESTS` (260) requests and
  `MAX_RUNTIME_MS` (20 min), and a streak of `BLACKOUT_STREAK` (25) consecutive
  429s with zero successes — or `STORM_STREAK` (60) with earlier successes —
  ends the sweep. The budget ends *querying*, not the run: whatever was fetched
  still gets built into the database and committed. The failure mode this stops:
  a blocked runner IP burning the whole 30-minute cap at ~4 s/request while the
  next queued run hammers the same un-recovered window. The 2026-12-15 02:16 run
  took **194 rate-limits on 194 requests and priced nothing**; five such runs in
  a row left the page ten hours stale.
- **Freshness-first queueing**: the 170 names are ordered by when each was last
  live (oldest first), derived from the previous database's `stale_at` /
  `fetched_at` — no schema change. A budget-limited sweep therefore stops on the
  *freshest* names and every run spends its budget on the stalest data.
- **Same data contract**: output schema is indistinguishable from the fallback:
  - `data/prices.json`: fetched_at, source, currency, volume/stale notes, prices[]
    with per-skin lowest_ask, wears[], st_lowest_ask, st_wears[], etc.
  - `data/history.json`: hourly snapshots, 30-day window, appended as run finishes.
- **Guards fail only on genuinely useless output** (they make the workflow red
  and commit nothing):
  - zero live prices across the whole run;
  - more than `BLOCK_UNRESOLVED_RATIO` (default 0.8) of names unresolved;
  - any skin ends up with no price in its column;
  - more than 25% of skins lose StatTrak.

  Anything in between commits green, with the failed names carried forward from
  the previous `prices.json` (stamped `stale_at`, rendered fading on the page).
  A carried value older than `MAX_STALE_HOURS` (48) drops to `N/A` instead of
  being recycled forever, so a multi-day blackout cannot masquerade as live
  data. Market-false N/A responses are *not* carried, because they represent
  the real absence of listings (e.g. a rare low-liquidity wear not selling at
  all) and should truly show as holes.

## Trade-offs vs the Fallback Fetcher

### Pros

- **Leniency on 429s**: by looking like a human, this variant encounters fewer
  persistent stalls. Measured: a healthy sweep finishes in ~9–10 min at a few
  dozen 429s; the bare-HTTP fetcher on the same runner needed ~8.5 min *and*
  still lost 10–20 names on a good day.
- **Simpler retry logic**: one sequential stream instead of a fixed 2-worker
  pool. No race conditions or cross-worker sharedDelay coordination, which
  reduces the surface for unpredictable pacing from Steam.
- **More robust to geographical edge cases**: real Steam regions occasionally
  throttle differently; a browser is just an "ordinary user" from Steam's point
  of view.

### Cons

- **Slower on any given request**: each page navigation needs two network hops
  (browser process → Chrome → Steam). The fallback fetcher is a single HTTP GET.
  Even with human-like jitter, this adds latency.
- **Higher CI cost**: the workflow must run `npx playwright install chromium` on
  every step (adds ~1–2 minutes of download time, plus disk space). The
  installed binaries are not tracked in the repo; CI re-installs each run.
- **Environment-bound**: if the Playwright install fails for any reason, the
  whole pipeline dies with a clear error message ("could not launch headless
  Chromium").
- **Throttling is not guaranteed**: Steam's server-side heuristics are opaque.
  The variant *can* still be throttled if GitHub's runner network has unique
  signatures, or if Playwright's Chromium build looks like the test runner.
  The circuit breaker is the mitigation: it stops hammering and commits what it
  has.

## How to Evaluate Runs

1. **Dispatch a run**: go to the Actions tab on `main` and click "Run workflow"
   (`workflow_dispatch`), or let the cron (every 10 min) fire.
2. **Read the fetch step log**:
   - `queried X names -> Y priced, Z not on market, U unresolved, ...`
     `U` is fine while it stays under `BLOCK_UNRESOLVED_RATIO`; carried names
     are stamped `stale_at` and retried first next run.
   - Watch for the `circuit breaker` / `sweep budget spent` lines: they mean the
     sweep stopped early on purpose. The run can still go green.
   - `rate-limits` counter: high = still being throttled, but with the breaker
     in place a throttled run no longer grinds the whole cap.
3. **Check the exit semantics**: a red run means *zero live prices*, *over 80%
   unresolved*, *a skin with no price*, or *>25% StatTrak missing*. A green run
   commits even with carried cells.

## What This Can and Cannot Test Offline

The offline harness (a local HTTP mock on port 18321, pointed at via
`MOCK_BASE`) proves:

- **JSON parsing** works correctly (money/volume parsing, stale fields, the
  thousands-separator edge cases of `parseMoney`).
- **Merge logic** (loadPrevPrices → carry unresolved, carry stamps oldest
  `stale_at`).
- **History thinning** (hourly snapshot dedup, 30-day roll-off).
- **Abort guards** (zero live prices, unresolved > 80%, lowest prices missing,
  >25% ST-missing) and the carry-forward + `MAX_STALE_HOURS` expiry path.

**What it CANNOT prove**:

- Real-browser behavior against Steam (cookies, user agent, headers).
- Reliability under actual 429 throttling (the mock returns 200 for everyone).
- Whether the approach is faster or slower at scale — that depends on
  server-side rate-limit heuristics that a mock cannot model.

The actual test harness assertions:

1. Run 1 with a clean complete mock → prices.json has no `stale_at` fields, all
   prices populated.
2. Run 2 with a name listed in the mock's fail set → that name carries
   forward from the previous run with `stale_at` = first run's `fetched_at`;
   other healthy names remain fresh.
3. Run 3 with the same fail set → `stale_at` stays the OLDEST (first run),
   not increasing each time the name is seen as missing.
4. A name carried with `stale_at` older than `MAX_STALE_HOURS` renders N/A and
   is not carried again.

This proves the logic side, not the transport side.

## Warnings

- **NEVER run against real Steam locally.** The test harness's mock returns
  deterministic prices, not the actual market; those are for offline logic
  verification only. `AGENTS.md` prohibits fetching against real data from this
  machine, and local success/failure says nothing about the GitHub Actions
  runner.
- **No local browser track**: Playwright binaries live in `~/.cache/ms-playwright`
  for testing purposes. CI runs `npx playwright install chromium` fresh each run,
  and `node_modules/` is kept out of the repo, so it stays small.
- **HTTPS in repo**: do NOT hardcode any PAT, cookie, or other credential
  constant in `fetch_prices_playwright.js`. The fetcher uses the public Steam
  endpoint only.
- **Swapping back to the fallback**: the fallback fetcher keeps its older 30%
  unresolved threshold and has no circuit breaker or sweep budget — restoring it
  as production without porting those is exactly the 2026-12-15 failure mode
  again.

## References

- `scripts/fetch_prices_playwright.js`: the production fetcher.
- `scripts/fetch_prices.js`: the fallback fetcher (bare HTTP, 2-worker pool).
- `.github/workflows/fetch-prices.yml`: the workflow that runs it (cron */10 +
  dispatch, commit-and-publish steps).
- `AGENTS.md`: hard rules, run benchmarks, Steam-API section, env overrides.
- `docs/`: the offline test harness notes referenced above.
