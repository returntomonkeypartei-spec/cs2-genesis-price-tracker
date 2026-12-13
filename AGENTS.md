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
        │  scripts/fetch_prices_playwright.js   (.github/workflows/fetch-prices.yml, cron */10)
        ▼
data/prices.json  ── committed to main ──► GitHub Pages deploy workflow
        │                       + "Publish site" step dispatches it   (.github/workflows/deploy-pages.yml)
        ▼
index.html  — browser re-reads data/prices.json every 60 s
```

Three moving parts, deliberately decoupled:

| File | Role |
|---|---|
| `scripts/fetch_prices_playwright.js` | The **only** thing that talks to an external price API. Writes `data/prices.json`. |
| `index.html` | Reads `data/prices.json` and renders it. Never calls any price API. |
| `.github/workflows/*` | `fetch-prices.yml` refreshes + commits the DB, then **always** publishes the site: a "Publish site" step dispatches `deploy-pages.yml` via the `workflow_dispatch` API (POST `…/actions/workflows/deploy-pages.yml/dispatches`, needs `actions: write`). The dispatch fires even when the commit was skipped (prices unchanged), so the site is republished after *every* fetch run, not just pushed ones. A push that does commit also triggers the Pages workflow on its own; both runs may start, and the Pages workflow's `cancel-in-progress` concurrency group dedupes them. |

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
   `fetch_prices.js` exits non-zero when more than 30% of names stay
   unresolved (likely a block); with fewer unresolved names it logs a
   warning and writes the partial database (missing rows render `N/A`).

## Data shape (`data/prices.json`)

Generated file — **never hand-edit it**.

```jsonc
{
  "fetched_at": "…ISO…",
  "source": "https://steamcommunity.com/market/ (Steam Community Market)",
  "currency": "USD",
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
- **Steam rate-limits hard from datacenter IPs (HTTP 429).** That is why the fetcher:
  - queries all 170 names (17×5×2) with a **2-worker pool** — the list is split
    in half and each worker queries its half **sequentially** (with retry rounds),
    while a **shared 429 counter** makes one worker's throttle slow both workers
    down, so the pair never hammers Steam while the other side is still cooling off;
  - uses adaptive backoff (`sharedDelay` doubles on 429 — one 429 costs a single
    short pause, not `delay*3` — and relaxes ×0.9 on success) capped by
    `MAX_DELAY_MS` (default **2500 ms**, base delay **350 ms**), plus up to
    `ROUNDS` retry passes with a `COOLDOWN_MS` cool-off (default **10 s**), and
  - aborts on a `MAX_RUNTIME_MS` budget (30 min — a safety cap only).
  A normal run logs dozens of 429s; that is the design point, not an accident.
  Tuning goal (user request, 2026-12-11): **maximise fetcher performance on the
  GitHub runner** — the cron interval is not a hard constraint, and skipped ticks
  are acceptable. Measured on GitHub Actions same day:
    - old pace (400ms/4000ms/20s): ~9.5 min, **170/170 priced**, 47 429s
    - fast pace (250ms/1500ms/8s): ~7.5 min, only **150/170 priced** (20
      unresolved → N/A cells), 196 429s — too aggressive, loses data
    - middle pace (350ms/2500ms/10s), measured 2026-12-11: **~8.5 min,
      160/170 priced (10 unresolved → N/A cells), 131 429s**. Unresolved
      names are re-queried on the *next* run (all 170 names are fetched
      every time), so transient gaps self-heal within one or two cycles.
      **Keep the pool at 2 workers** (more workers converts a slow run
      into an empty one). The speed/coverage trade-off above is the
      reason the cron interval (now 10 min) is a soft target, not a
      guarantee. The commit step also retries the push with a rebase when a
      human push lands first ("fetch first" — this failed the 2026-12-11
      16:29 scheduled run).
- Env overrides: `OUT_FILE`, `STEAM_CURRENCY`, `REQUEST_DELAY_MS`, `MAX_DELAY_MS`,
  `HISTORY_DAYS`. `STEAM_CURRENCY` defaults to `"3"` (EUR); set to `"1"` for USD.
  `COOLDOWN_MS` and `MAX_RUNTIME_MS` are constants in the script.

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
their rarities are in `skins.json` and the `RARITY` map in `fetch_prices.js`;
that list was cross-referenced against multiple sources, so don't "fix" it from
memory. Rarity tiers used: Covert (2), Classified (3), Restricted (5), Mil-Spec (7).

## Not affiliated with Valve or Steam Community Market.
