# CS2 Genesis Terminal — Live Price Tracker

A single-file, static webpage that displays **live prices (in EUR)** for all 17 skins in the
**Sealed Genesis Terminal** (Genesis Collection, CS2 — September 2025 update).

Styled like a late-90s GeoCities / Windows 95 page.

- **Live site:** <https://returntomonkeypartei-spec.github.io/cs2-genesis-price-tracker/>
- **Repository:** <https://github.com/returntomonkeypartei-spec/cs2-genesis-price-tracker>

## Architecture

```
Steam Community Market priceoverview API (no key)
        │  .github/workflows/fetch-prices.yml (GitHub Actions, every 10 min)
        │  FOUR parallel Steam-only lanes, two egress pools × two transports:
        │    fetch-pw-ubuntu    Playwright lane, ubuntu pool    (MAX_REQUESTS=200)
        │    fetch-pw-windows   Playwright lane, windows pool   (MAX_REQUESTS=180)
        │    fetch-http-windows bare-HTTP lane, windows pool    (MAX_REQUESTS=140)
        │    fetch-http-ubuntu  bare-HTTP lane, ubuntu pool     (MAX_REQUESTS=60)
        │  each lane writes its own lane-local prices+history pair, uploaded as an artifact
        ▼
judge (scripts/judge_lanes.js) — validates every lane's pair, picks the best,
        │  commits its winner VERBATIM to data/prices.json + data/history.json
        ▼
data/prices.json + data/history.json  ── committed to main ──► GitHub Pages deploy workflow
        │                                                      (.github/workflows/deploy-pages.yml)
        ▼
index.html  — browser re-reads the database every 60 s
```

- **`data/prices.json` + `data/history.json` are the databases.** The page
  displays *only* what is in those files — no prices are hardcoded and the
  browser never calls the price API directly. `history.json` is a 30-day
  snapshot log (one entry per hourly window, capped at 30×24 points) of the
  lowest normal and StatTrak™ ask per skin, used for the TREND 30D sparklines.
- **`scripts/fetch_prices_playwright.js`** (the *browser* lane) queries the
  official [Steam Community Market `priceoverview` endpoint](https://steamcommunity.com/market/priceoverview/?appid=730&currency=3&market_hash_name=)
  through a headless Chromium browser: it opens one real tab and navigates it to
  each of the **170 market hash names (17 skins × 5 wears × 2)**, with
  human-like jitter between requests. Real browser traffic is why Steam
  throttles it far less than a bare HTTP client. When Steam is throttling the
  runner, a circuit breaker and a request/time budget end the sweep early and
  the missed names are carried forward and retried first on the next run.
- **`scripts/fetch_prices.js`** (the *bare-HTTP* lane) does the same queries
  with keyless `fetch()` in a 2-worker pool, and is a **first-class race lane**
  (not just a fallback). Both lanes send the same static browser-shaped Chrome
  header set on every request.
- **`.github/workflows/fetch-prices.yml`** (GitHub Actions, cron `*/10`) runs
  **four Steam-only lanes in parallel** — two egress pools (ubuntu, windows)
  crossed with two transports (Playwright, bare-HTTP) — because GitHub's runner
  egress pools get hard-blocked by Steam on minutes-to-hours timescales and the
  pools block *independently*. Each lane writes its own lane-local pair and
  uploads it as an artifact; the **judge** (`scripts/judge_lanes.js`) then
  validates every lane's pair and commits the **best** one (most live prices,
  then fastest, then fewest 429s) verbatim to `data/prices.json` +
  `data/history.json`. If a lane's pair is seed-unchanged, all-lanes-invalid,
  or otherwise broken by the fetcher's guards (**no live price at all**, more
  than 80% of names unresolved, any skin with no price, or a quarter missing
  StatTrak™), the judge is a green no-op and the last-good database stays
  deployed. It then always dispatches the Pages deploy, so the site
  republishes after every run. A `vars.RACE_LANES` repo variable is the kill
  switch (default-ON): `"0"` = pause, `"1"` = the Playwright baseline lane
  only, `"4"` (or any other value) = full race. Note: the gate treats an
  *absent* variable as "run the full race," but an absent variable was observed
  (2026-12-15) to skip the whole run — so keep `RACE_LANES=4` set explicitly
  for a reliable steady state.
- **`index.html`** re-fetches the databases every 60 s and renders exactly what
  they contain: per weapon, two stacked condition columns (LOWEST PRICE and
  STATTRAK™, all 5 wears best-on-top, cheapest priced condition highlighted)
  plus a TREND 30D column with 30-day sparklines for the normal and StatTrak™
  lowest asks (green / orange), and 24h volume. If a live query fails for a
  name, the fetcher carries the previous price forward and stamps it
  `stale_at`; the page shows that value with a `*` mark and fades the text the
  older the value is (solid up to an hour, down to 30% opacity by 48 h).

  Note: `volume_24h` in the database is **units sold on the Steam market in the
  last 24 hours — not the number of active listings.** The page labels that
  column `SOLD 24H` accordingly.

## Run the page

No build step, no dependencies. Because the page loads its data with `fetch()`,
serve it over HTTP (it will **not** work opened via `file://`):

```
python3 -m http.server 8000
# then visit http://localhost:8000
```

The repository includes `.github/workflows/deploy-pages.yml`, which automatically
publishes the site to GitHub Pages whenever `main` changes. That means each new
price-database commit is deployed automatically. It can also be started manually
from the Actions tab.

After the first successful deployment, the site is live at:

```
https://returntomonkeypartei-spec.github.io/cs2-genesis-price-tracker/
```

Pages serves `data/prices.json` with the correct same-origin access for the browser.

## Regenerate the database manually

```
npm install && npx playwright install chromium
node scripts/fetch_prices_playwright.js   # needs internet; writes data/prices.json and data/history.json
```

The bare-HTTP fetcher (`node scripts/fetch_prices.js`) is a first-class
alternative — it works without any install step, but takes roughly 5× more
429s than the Playwright lane from the same IP.

Optional env overrides: `STEAM_CURRENCY` (Steam currency id, defaults to `3` =
EUR; set `1` for USD), `OUT_FILE` (target path — use a `/tmp` path to test
without touching the committed database), and `HISTORY_FILE` (the `history.json`
twin of `OUT_FILE`; both fetchers read their previous database and history from
those paths, so a fresh path has no prior state). The GitHub Actions lanes set
these to lane-local paths, seed them from the repo's last-good pair, and add
`METRICS_FILE` for the judge's tie-breaks.

## Contributing

See [AGENTS.md](AGENTS.md) for contributor/agent guidelines: the hard rules
(Steam-only data source, no hardcoded prices, the 90s aesthetic, refresh
intervals), the Steam API quirks, and the sandbox/git gotchas in this
environment.

## Not affiliated with Valve or the Steam Community Market.
