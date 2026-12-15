# CS2 Genesis Terminal — Live Price Tracker

A single-file, static webpage that displays **live prices (in EUR)** for all 17 skins in the
**Sealed Genesis Terminal** (Genesis Collection, CS2 — September 2025 update).

Styled like a late-90s GeoCities / Windows 95 page.

- **Live site:** <https://returntomonkeypartei-spec.github.io/cs2-genesis-price-tracker/>
- **Repository:** <https://github.com/returntomonkeypartei-spec/cs2-genesis-price-tracker>

## Architecture

```
Steam Community Market priceoverview API (no key)
        │  scripts/fetch_prices_playwright.js (GitHub Actions, every 10 min)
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
- **`scripts/fetch_prices_playwright.js`** queries the official
  [Steam Community Market `priceoverview` endpoint](https://steamcommunity.com/market/priceoverview/?appid=730&currency=3&market_hash_name=)
  through a headless Chromium browser: it opens one real tab and navigates it to
  each of the **170 market hash names (17 skins × 5 wears × 2)**, with
  human-like jitter between requests. This looks like ordinary browsing, so
  Steam throttles it far less than a bare HTTP client — a healthy sweep prices
  all 170 names in about 9–10 minutes with a few dozen 429s. When Steam is
  throttling the runner harder, the fetcher does not grind for half an hour: a
  circuit breaker and a request/time budget end the sweep early, the names it
  missed are carried forward and retried first on the next run, and the run
  still commits. It needs `npm install` (pulls in Playwright) and a Chromium
  download (`npx playwright install chromium`); both
  happen in the workflow, not in the page. A fallback HTTP fetcher,
  `scripts/fetch_prices.js`, is kept in the repo as a second source.
- **`.github/workflows/fetch-prices.yml`** (GitHub Actions, cron `*/10`) runs
  the production fetcher (`scripts/fetch_prices_playwright.js`) which writes
  both `data/prices.json` and `data/history.json`, and commits both files back
  to `main`. The commit is skipped when nothing changed, and a run that can
  deliver no usable database — **no live price at all**, or more than 80% of
  names unresolved, or any skin with no price, or a quarter of the skins
  missing StatTrak™ — **fails the workflow** so no broken or all-stale database
  is ever committed. In between, whatever it did price is committed with the
  missing names carried forward. It then
  always dispatches the Pages deploy, so the site republishes after every run.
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

The fallback HTTP fetcher (`node scripts/fetch_prices.js`) works without any
install step.

Optional env overrides: `STEAM_CURRENCY` (Steam currency id, defaults to `3` = EUR;
set `1` for USD) and `OUT_FILE` (target path — use a `/tmp` path to test without
touching the committed database).

## Contributing

See [AGENTS.md](AGENTS.md) for contributor/agent guidelines: the hard rules
(Steam-only data source, no hardcoded prices, the 90s aesthetic, refresh
intervals), the Steam API quirks, and the sandbox/git gotchas in this
environment.

## Not affiliated with Valve or the Steam Community Market.
