# AGENTS.md — Genesis Terminal Price Tracker

Working notes for anyone (human or agent) editing this repo. Read this before
changing the page, the fetcher, or the workflows.

## What this project is

A single-file, late-90s (GeoCities / Windows 95) styled static webpage that shows
current Steam Community Market prices for the 17 skins inside the CS2 **Sealed
Genesis Terminal** (Genesis Collection, September 2025 "Show Off" update).

Live site: https://returntomonkeypartei-spec.github.io/cs2-genesis-price-tracker/
Repo: `returntomonkeypartei-spec/cs2-genesis-price-tracker` (public, branch `main`).

## Architecture

```
Steam Community Market (priceoverview API, no key)
        │  .github/workflows/fetch-prices.yml, cron */10
        │  FOUR parallel Steam-only lanes, two pools × two transports:
        │    fetch-pw-ubuntu    Playwright, ubuntu pool    (MAX_REQUESTS=200)
        │    fetch-pw-windows   Playwright, windows pool   (MAX_REQUESTS=180, ROUNDS=1)
        │    fetch-http-windows bare HTTP,  windows pool   (MAX_REQUESTS=140, ROUNDS=2)
        │    fetch-http-ubuntu  bare HTTP,  ubuntu pool    (MAX_REQUESTS=60, probe)
        │  each lane writes its OWN lane-local prices+history pair, uploads as artifact
        ▼
  judge (scripts/judge_lanes.js) — validates every lane pair, picks the best,
        │  copies that pair VERBATIM to data/prices.json + data/history.json
        ▼
data/prices.json + data/history.json  ── committed to main ──► GitHub Pages deploy
        │                              + "Publish site" step dispatches it   (deploy-pages.yml)
        ▼
index.html  — browser re-reads data/prices.json every 60 s
```

Deliberately decoupled:

| File | Role |
|---|---|
| `scripts/fetch_prices_playwright.js` | The **browser** fetcher — a headless Chromium lane. Runs as two lanes: `fetch-pw-ubuntu` (the baseline, `MAX_REQUESTS=200`) and `fetch-pw-windows` (`MAX_REQUESTS=180`, `ROUNDS=1`). Real browser headers + a cookie jar that survives the whole run is why it beats the bare-HTTP client on 429s. |
| `scripts/fetch_prices.js` | The **bare-HTTP** fetcher — keyless `fetch()` with a 2-worker pool and static browser-shaped headers. Runs as two lanes: `fetch-http-windows` (`MAX_REQUESTS=140`, `ROUNDS=2`) and `fetch-http-ubuntu` (`MAX_REQUESTS=60`, a cheap probe that cheaply answers "is the ubuntu pool blocked right now?"). First-class race lane, not a fallback. |
| `scripts/judge_lanes.js` | The **judge** — a single decision point. Validates every lane's pair against the fetcher's own guards plus a seed-unchanged check, picks the winner (max live cells, then fastest wall-clock, then fewest 429s, then fixed lane priority), and copies the winner's pair verbatim to `data/prices.json` + `data/history.json`. One writer, one pair, so the two files can never desync. All lanes invalid → green no-op, last-good DB stays, site is still republished. |
| `index.html` | Reads `data/prices.json` and renders it. Never calls any price API. |
| `.github/workflows/*` | `fetch-prices.yml` races the four lanes, then the judge refreshes + commits the DB, and **always** publishes the site: a "Publish site" step dispatches `deploy-pages.yml` via the `workflow_dispatch` API (POST `…/actions/workflows/deploy-pages.yml/dispatches`, needs `actions: write`). The dispatch fires even when the commit was skipped (all lanes rejected, no data moved), so the site is republished after *every* fetch run, not just pushed ones. A push that does commit also triggers the Pages workflow on its own; both runs may start, and the Pages workflow's `cancel-in-progress` concurrency group dedupes them. |

## The lane race (added 2026-12-15, after GHA egress blocks)

GitHub's runner egress pools get **hard-blocked by Steam** (HTTP 429 on every request)
on minutes-to-hours timescales, and the **ubuntu and windows pools block
independently**. A single fetcher on a single pool meant one blocked pool = a stale
page for hours — that is what left the site stuck on a 10:55 UTC database all
afternoon. So `fetch-prices.yml` now runs **four Steam-only lanes in parallel**
(two egress pools × two transports, proven shapes only — no new fetcher
experiments in-lane) and lets the judge pick the best. The design rules, in
order:

- **Steam-only.** Every lane hits the Steam Community Market `priceoverview`
  endpoint. No CSFloat, no aggregator, no mirror. This was an explicit user
  correction and still binds the lanes.
- **Each lane is self-contained.** It seeds a lane-local `prices.json` +
  `history.json` from the repo's last-good pair (both fetchers read their
  previous DB from the `OUT_FILE` / `HISTORY_FILE` path, so a fresh path must be
  seeded first), runs its fetcher into the lane-local files, and uploads the pair
  plus a `metrics.json` as a **per-lane artifact**. There is no union-merge of
  lanes — a lane's pair is self-consistent by construction.
- **The judge is the only writer.** It downloads whatever lane artifacts exist
  (missing / failed lanes are tolerated), validates each, and copies the winner's
  pair verbatim. `needs: [all four lanes]` on the judge + its `if: always()`
  mean one red lane never cancels the others or the judge (lanes are
  independent jobs; the judge simply runs after all of them settle, whatever
  their outcome).
- **Seed-unchanged guard.** A lane whose fetch step was throttled uploads its
  untouched seed. Without the guard, a fully-blocked race would commit the old
  DB back onto itself; with it, the judge rejects seed-unchanged pairs and the
  run is a green no-op.
- **Kill switch: `vars.RACE_LANES`** (repo variable, Settings → Variables,
  workflow scope). The gate is default-ON: a value of **`"0"`** pauses (every
  lane and the judge skip, the site keeps serving last-good data), **`"1"`** runs
  the baseline lane only (`fetch-pw-ubuntu`), and **anything else** (including
  the explicit **`"4"`**) runs the full four-lane race. The intended default
  when the variable is *absent* is "full race" — but on 2026-12-15 an **absent
  variable was observed to skip the entire run** (dispatches `49550037245`,
  `49551024075`, `49551226111` — all five jobs `skipped`, including the
  `if: always()` judge), behaving like `"0"` rather than like the documented
  default. Explicitly **setting `RACE_LANES=4`** reliably runs the full race
  (run `49551385532`, all four lanes + judge executed). Root cause of the
  absent-variable skip is a GHA expression-evaluation quirk, not the gate
  logic (the `if:` lines are already default-on). **Recommended steady state:
  keep `RACE_LANES=4` set explicitly** so the race does not depend on the
  variable's *absence*.
- **Staggered starts + serialised ticks.** Lanes start 0 / 6 / 12 / 18 s apart so
  their first requests don't land in the same instant; runs are serialised per
  ref (concurrency group, `cancel-in-progress: false`), so a throttled tick
  queues the next one behind it rather than piling more requests into the same
  block window.
- **Pressure bound.** A healthy tick now issues ~580 total Steam requests
  (200+180+140+60) against ~291 for the old single Playwright sweep — 2–3× the
  load, accepted deliberately. That is the price of keeping one lane live when
  the others' pool is blocked; the cheap `http-ubuntu` probe is the cheap early
  signal, and the stagger spreads the first requests.

Judge selection detail: among valid lanes, pick **max `pcount_live`** (the count
of live wear cells — `price != null && !stale_at` across `wears` + `st_wears`),
breaking ties by lane wall-clock elapsed (from `metrics.json`), then 429 count,
then fixed priority `pw-windows > pw-ubuntu > http-windows > http-ubuntu`.

First live four-lane execution (recorded 2026-12-15): dispatch run
`49551385532` was the first tick where all four lanes actually ran together
(`RACE_LANES=4`). Both egress pools were hard-blocked by Steam at that instant,
so every lane logged `0 priced, 170 unresolved, 25/25 rate-limits` and each
fetcher correctly refused to write a zero-live pair; the judge rejected all
four (seed-unchanged) and went **green no-op**, keeping the last-good DB
(`fetched_at 2026-12-15T10:55:52.855Z`) and still republishing the site. That
is the designed behaviour under a simultaneous block — not a regression. The
next tick where ≥1 lane succeeds is the real "best lane + timing" benchmark to
record here (winner lane, per-lane `elapsed_ms` / 429 counts, and the win
margin against the others).

## Hard rules (from the user — do not violate)

1. **Prices must always come from Steam Community Market**, not CSFloat or any
   other aggregator. This was an explicit correction.
2. **Display only fetched data.** No skin price may ever be hardcoded into
   `index.html`. If a value is missing from the JSON, it renders `N/A` / `--`.
   Static metadata that is *not* a price (the 17-skin list, rarity tiers) is fine
   and lives in `skins.json` / the `RARITY` map.
3. **Keep the 90s aesthetic.** Win95 gray `#c0c0c0` window chrome with
   `outset`/`inset` borders, teal `#008080` dotted desktop, title bar with
   `[_][□][✕]`, Comic Sans / MS Sans Serif, `<marquee>` ticker, blinking
   "LIVE PRICE TRACKER", `[BEST VIEWED IN 800x600]`
   badges. Fixed ~960px width. New features must look native to that era.
4. **The page refreshes every 60 s** (`REFRESH_MS`); the bot cron targets 10 min
   (widened from 5 on 2026-12-11 — a typical run takes ~8.5 min, and GitHub
   skips any tick whose previous run is still in progress, so a 5-min interval
   mostly burned skipped ticks). The cron cadence is a soft target — what
   matters is that the fetcher is as fast as the GitHub runner allows; a run
   that outlasts the interval simply makes that tick get skipped, which is
   acceptable. Preserve the 60 s page refresh; adjust the cron only if the
   user asks.
   **GitHub's scheduler itself delays or skips `schedule` runs after a busy
   stretch of repo activity** (observed 2026-12-11: the 18:00/18:10 UTC ticks
   never fired while pushes/manual runs kept landing). That is platform
   behavior, not a config bug — do not "fix" it by adding triggers; for a
   guaranteed refresh use `workflow_dispatch`, and don't chase a missing tick
   as an incident.
5. A failing fetch must **fail the workflow**, never commit a broken database.
   A run that produced **no live price at all** always exits non-zero in both
   fetchers: the Playwright fetcher has a dedicated zero-live guard
   (`lookup.size === 0` → "refusing to commit a database with zero live
   prices"); the HTTP fetcher reaches the same result through its other guards
   (every name unresolved → the `>BLOCK_UNRESOLVED_RATIO` guard; and/or every
   skin's column empty → the per-skin "no prices at all" guard). The remaining
   guards are shared: when more than `BLOCK_UNRESOLVED_RATIO` (default 80% —
   the HTTP fetcher's guard was aligned to this same threshold on 2026-12-15;
   it no longer uses an older 30% number) of names stay unresolved, when any
   skin ends up with no price in its column, or when a quarter of the skins
   lose StatTrak. Anything
   in between commits, with the failed names carried forward and stamped
   `stale_at`; a carried value older than `MAX_STALE_HOURS` (48) renders `N/A`
   instead. "Broken" means *no usable data or data lying about its age* — not
   merely "some names throttled", because refusing the commit on a
   partial-but-live sweep is what left the page ten hours stale on 2026-12-15.
   In the race, each lane's pair is checked against these guards **by the
   judge**, on top of the seed-unchanged check, before the winner is allowed
   to write `data/prices.json`.

## Data shape (`data/prices.json`)

Generated file — **never hand-edit it**.

```jsonc
{
  "fetched_at": "…ISO…",
  "source": "https://steamcommunity.com/market/ (Steam Community Market)",
  "currency": "EUR",
  "volume_note": "volume_24h = units sold … (not active listings)",
  "prices": [
    {
      "market_hash_name_base": "M4A4 | Full Throttle",
      "rarity": "Covert",
      "lowest_ask": 12.34, "lowest_ask_cents": 1234,
      "lowest_ask_wear": "Field-Tested",
      "lowest_ask_median": 15.00, "volume_24h": 5,
      "wears": [ { "wear": "Factory New", "price": …, "price_cents": …,
                   "median_price": …, "volume_24h": … }, … ]
    }
  ]
}
```

**Important semantic gotcha:** Steam's `volume` field is **24-hour units sold**,
*not* the number of active listings (CSFloat's `quantity` was listings). The UI
column is labelled `SOLD 24H` accordingly. Don't relabel it "For Sale" again.

## The Steam API, and why the fetcher looks the way it does

- Endpoint: `https://steamcommunity.com/market/priceoverview/?appid=730&currency=3&market_hash_name=<name>`
  — public, **no key**, EUR by default (`currency=3`); override with `STEAM_CURRENCY=1` for USD.
- Response: `{"success":true,"lowest_price":"$38.73","volume":"15","median_price":"$40.45"}`.
  `{"success":true}` with no prices = item not listed.
- Prices come back as **strings** (`"$1,234.56"`); `parseMoney()` handles that.
- Market hash names append the wear in parens, and the wear set is exactly:
  `Factory New, Minimal Wear, Field-Tested, Well-Worn, Battle-Scarred`.
  Note **`Field-Tested`** — an earlier "Field New" typo silently produced all-N/A rows.
- **Steam rate-limits hard from datacenter IPs (HTTP 429).** The block state
  flaps on minutes-to-hours timescales: the runner IP pool can be fully
  blocked (429 on every request, 0 prices → run red by design, nothing
  committed, the last good database stays deployed) at 11:13 UTC while the
  same code fetched 170/170 fine at 10:55 UTC (both observed 2026-12-15).
  A red "Steam returned no live price" run is therefore a *throttle
  incident to wait out*, not a code regression — check the last successful
  run's age before touching the fetcher. There are two
  fetchers, and the split matters:
  - **Browser lane: `scripts/fetch_prices_playwright.js`** — ONE headless Chromium,
    ONE persistent context, ONE tab, one `page.goto()` per name, in sequence, with
    a human-shaped 800–2000 ms pause and adaptive 429 backoff on top. Real browser
    traffic is the point: the same runner under the bare-HTTP fetcher took ~5× the
    429s.
  - **Bare-HTTP lane: `scripts/fetch_prices.js`** — keyless `fetch()` with a
    **2-worker pool** (list split in half, each half sequential, one **shared** 429
    counter so one worker's throttle slows both). Keep the pool at 2 workers: more
    converts a slow run into an empty one.
  - **Header policy (both lanes, every Steam request).** Send the static
    browser-shaped Chrome desktop header set — `User-Agent`
    `Mozilla/5.0 (Windows NT 10.0; Win64; x64) … Chrome/138 …`,
    `Accept: application/json, text/plain, */*`, `Accept-Language:
    en-US,en;q=0.9`, `Referer: https://steamcommunity.com/market/`,
    `Sec-Fetch-Dest: empty`, `Sec-Fetch-Mode: cors`, `Sec-Fetch-Site:
    same-origin`, plus `sec-ch-ua` / `sec-ch-ua-mobile: ?0` /
    `sec-ch-ua-platform: "Windows"`. In the bare-HTTP fetcher this is the
    `BROWSER_HEADERS` constant; the Playwright lane inherits the real page
    origin, UA and cookie jar by construction. Deliberately **not**
    randomized: UA rotation is itself a bot signal — the same browser-shaped
    header set on every request, every time.
  - **Metrics.** Both fetchers write a `metrics.json` when `METRICS_FILE` is
    set: `{requests, rateLimited, elapsed_ms, priced, not_found,
    unresolved}`. The lanes point it at the lane-local path and the judge
    reads it for its tie-breaks (wall-clock, 429 count).
  The Playwright fetcher's failure handling, rewritten 2026-12-15 after five red
  runs in a row, is the part to understand before touching it:
  - **The sweep has a budget, the run does not.** `MAX_REQUESTS` (260) and
    `MAX_RUNTIME_MS` (20 min) stop *querying*, not the run: whatever was fetched
    still gets built into the database and committed. Measured shapes to keep in
    mind — healthy sweep: 194 requests, 24 of them 429s, **170/170 priced, ~9 min**;
    throttled: ~291 requests, 168 429s, 123 priced.
  - **Circuit breaker.** `BLACKOUT_STREAK` (25) consecutive 429s with *zero*
    successes, or `STORM_STREAK` (60) with earlier successes, ends the sweep.
    Reason: hammering a blocked IP is self-reinforcing. The 2026-12-15 02:16 run
    spent the entire 30-minute cap at ~4 s/request, took **194 rate-limits on 194
    requests, priced nothing**, and because runs queue back-to-back
    (`cancel-in-progress: false`) the next run started hammering into the same
    un-recovered window. Five runs, ten hours of stale data.
  - **Freshness-first queueing.** The 170 names are ordered by when each was last
    live (oldest first; derived from the previous database's `stale_at` /
    `fetched_at`, so no schema change). A budget-limited run therefore stops on
    the *freshest* names and every run spends its budget on the stalest data,
    which caps worst-case staleness near an hour instead of "these tail names are
    never re-queried".
  - **Guards fail only on genuinely useless output:** zero live prices the whole
    run, more than `BLOCK_UNRESOLVED_RATIO` (0.8) of names unresolved, a skin with
    no price in either column, or >25% of skins missing StatTrak. A carried
    value older than `MAX_STALE_HOURS` (48) drops to `N/A` instead of being
    recycled forever, so a multi-day blackout cannot masquerade as live data.
  The old design's mistake was the opposite: a 30% unresolved guard turned a run
  that had *priced 123 names* into a red run that committed nothing. A partial
  green commit is better than a full red one, as long as nothing stale pretends
  to be fresh — which is what the 48-hour expiry is for.
  - Env overrides on the Playwright fetcher: `OUT_FILE`, `HISTORY_FILE`,
    `STEAM_CURRENCY`, `TEST_SKINS`, `MOCK_BASE`, `REQUEST_DELAY_MS` (800),
    `MAX_DELAY_MS` (3000), `ROUNDS` (2), `MAX_REQUESTS` (260), `MAX_RUNTIME_MS`
    (20 min), `BLOCK_UNRESOLVED_RATIO` (0.8), `MAX_STALE_HOURS` (48),
    `HISTORY_DAYS` (30), `METRICS_FILE`. `STEAM_CURRENCY` defaults to `"3"`
    (EUR); set `"1"` for USD. `COOLDOWN_MS` (10 s) and the streak caps are
    constants in the script. The lane budget is set per-lane by the workflow
    (see the race section above), not in the script.
- Tuning goal (user request, 2026-12-11, still the rule): **maximise fetcher
  performance on the GitHub runner** — the cron interval is a soft target, not a
  guarantee, and a skipped tick is acceptable. History of the HTTP fetcher's pace,
  measured on GitHub Actions 2026-12-11 (useful when re-tuning the http lanes):
    - old pace (400ms/4000ms/20s): ~9.5 min, 170/170 priced, 47 429s
    - fast pace (250ms/1500ms/8s): ~7.5 min, only 150/170 priced, 196 429s — too
      aggressive, loses data
    - middle pace (350ms/2500ms/10s): ~8.5 min, 160/170 priced, 131 429s
  The judge's commit step also retries the push when something lands between
  checkout and push ("fetch first" — a human push killed the 2026-12-11 16:29
  scheduled run; a concurrent *bot* commit killed the 2026-12-15 11:04
  dispatch). The retry is `git pull --rebase`; if that conflicts it is
  expected — two full rewrites of the regenerated `data/prices.json` /
  `data/history.json` can never 3-way-merge — so the step resolves both files
  with `git checkout --theirs`, `git add`s them and continues the rebase with
  `GIT_EDITOR=true` (no TTY on the runner). Note the safety argument is NOT
  "ours is always the fresher timestamp": since the race design, pushes land
  in judge order, not in any guarantee of fetch freshness, and a human push
  can carry newer data. What *is* guaranteed is that the pair this run's
  judge wrote is **self-consistent** (one lane's prices + that lane's history,
  copied verbatim by a single writer) and **guard-validated** (judge guards G1–
  G4 + seed-unchanged check), so adopting it over the conflicted remote copy
  can never leave a desynced or stale-masquerading-as-live pair. Don't
  "simplify" this back to a bare `git pull --rebase` — that is exactly the
  step that goes red.

## Verification before you claim it works

- **Do not run the fetcher locally or locally trigger the workflow** to check
  that the site works. Local runs (and manual `gh workflow run`) test this
  machine, not the GitHub Actions server where the workflow actually runs on
  every push (and every 10 minutes on its own). The GitHub server uses a
  different IP and different rate-limit state, so a local success/failure says
  nothing about what the workflow will do there. To verify the fetcher or the
  workflow, push the change to `main` and watch the GitHub Actions tab —
  `gh run view <id>` or `gh run list --limit 5` — until it reports `success`.
  The live `data/prices.json` is always produced by the GitHub Actions runner
  on the GitHub server.
- `node scripts/fetch_prices.js` with `OUT_FILE=/tmp/…` may only be run as a
  **local syntax check** (it confirms the script starts and the Steam API is
  reachable from this machine). Do not use its exit status as a sign that the
  workflow will succeed or that the site will show updated prices.
- The page is plain browser JS, so test it offline under Node the way it's been
  tested all along: extract the `<script>` body into `/tmp`, stub `document`,
  `fetch`, `localStorage`, `setInterval`, feed it the real JSON, and assert row
  count, "DB LINK OK", the wear-filter path, and that no `undefined`/`NaN`/
  `[object Object]` leaks into cells. Keep harness files in `/tmp`, not the repo.
- After pushing, **actually check the deployment**: `gh run view <id>` for the
  Pages workflow should be ✓, and
  `curl -s https://returntomonkeypartei-spec.github.io/cs2-genesis-price-tracker/data/prices.json`
  should show the new `source`. Don't report "done" from a successful push alone.
- **`deploy-pages.yml` keeps its upload and deploy in separate jobs
  (`deploy: needs: upload`).** If the red deploy says `No artifacts named
  'github-pages' were found` while its "Upload site artifact" step is green,
  the old single-job shape raced the artifact-metadata lookup:
  `deploy-pages` looked up the artifact ~0.2 s after `upload-pages-artifact`
  finished, inside the propagation window. Runs `49523907648` (10:56Z) and
  `49529648817` (11:29Z, 2026-12-15) failed exactly that way, with green
  deploys in between — the race is probabilistic (it only loses when metadata
  propagation lags), which is what made the reds look random. Split into two jobs (GitHub's own
  recommended Pages pattern) so the deploy job only starts once the upload
  job, and therefore the artifact, is fully committed. Do **not** merge the
  two jobs back into one.
- **A second, *different* class of red deploy: `Failed to create deployment
  (status: 500)`** (run `49531546686`, 11:40Z, 2026-12-15). That is a
  transient GitHub **Pages-backend** outage, not the artifact race above —
  notice the log says "Found **1** artifact(s)" first, so the two-job split
  worked and the metadata lookup succeeded; it is the `deploy-pages` action's
  *deployment-creation API call* that failed with a 500. The action's own
  hint applies: *"is githubstatus.com reporting a Pages outage? Please
  re-run the deployment at a later time."* Triage rule: **Found 0
  artifacts → structural, check the job split; status 500 → platform-side,
  just re-run.** Either way the last successfully deployed build stays live,
  so a red deploy never blanks the site.
- The page needs HTTP — opening `index.html` via `file://` breaks `fetch()`.
  Locally: `python3 -m http.server 8000`.

## Sandbox / git environment quirks (these all bit us once)

- **No global git identity exists here.** Every commit and every rebase needs:
  `git -c user.name="returntomonkeypartei-spec" -c user.email="returntomonkeypartei-spec@users.noreply.github.com" …`
  A bare `git pull --rebase` fails mid-flight with "Committer identity unknown".
- **Commit messages must end with** a blank line and:
  `Co-Authored-By: Claude Code <noreply@anthropic.com>`
  PR descriptions end with: `🤖 Generated with [Claude Code](https://claude.com/claude-code)`
- The remote is **HTTPS on purpose**. SSH hangs on the host-key prompt. Pushes
  sometimes race the bot's own commits — rebase (with the `-c` identity above)
  rather than force-pushing. Never force-push over a bot commit.
- `gh` is authenticated with a PAT in `~/.config/gh/hosts.yml`. **Never print,
  echo, or commit that token or that file.**
- The bot commits as `github-actions[bot]`, and skips the commit if prices are
  unchanged, so quiet history is normal.
- Making the repo public, and any outward-facing publish, needs explicit user
  confirmation. It was given for this repo; don't extend that to new repos or
  visibility changes without asking again.
- Treat on-disk changes to `data/prices.json` as legitimate bot output — current,
  not something to revert.

## Non-obvious domain detail

"Genesis Terminal" is the community name for the container from the **Genesis
Collection** (17 community weapon skins — no knives or gloves). The exact 17 and
their rarities are in `skins.json` and the `RARITY` map in both fetchers;
that list was cross-referenced against multiple sources, so don't "fix" it from
memory. Rarity tiers used: Covert (2), Classified (3), Restricted (5), Mil-Spec (7).

## Not affiliated with Valve or Steam Community Market.
