# CS2 Genesis Terminal — Live Price Tracker

A single-file, static webpage that displays **live prices** for all 17 skins in the
**Sealed Genesis Terminal** (Genesis Collection, CS2 — September 2025 update).

Styled like a late-90s GeoCities / Windows 95 page.

## Architecture

```
Steam Community Market priceoverview API (no key)
        │  scripts/fetch_prices.js (GitHub Actions, every 15 min)
        ▼
data/prices.json  ── committed to main ──► GitHub Pages deploy workflow
        │                                    (.github/workflows/deploy-pages.yml)
        ▼
index.html  — browser re-reads the database every 60 s
```

- **`data/prices.json` is the single database.** The page displays *only* what is
  in that file — no prices are hardcoded and the browser never calls the price
  API directly.
- **`scripts/fetch_prices.js`** queries the official
  [Steam Community Market `priceoverview` endpoint](https://steamcommunity.com/market/priceoverview/?appid=730&currency=1&market_hash_name=)
  — public, no API key, USD via `currency=1`. It fans out to all
  **85 market hash names (17 skins × 5 wears)** and requests them **sequentially**
  with **adaptive 429 backoff** (the delay doubles on each rate-limit, relaxes on
  success, and capped by `MAX_DELAY_MS`; unresolved names are retried in later
  rounds after a cool-off). Steam throttles hard from datacenter IPs, so a normal
  run logs a dozen-plus 429s and takes a few minutes — that is expected.
- **`.github/workflows/fetch-prices.yml`** (GitHub Actions, cron `*/15`) runs the
  fetcher, writes the result to `data/prices.json` and commits it back to `main`.
  The commit is skipped when nothing changed, and a run that leaves too many
  names unresolved **fails the workflow** so no broken database is ever committed.
- **`index.html`** re-fetches `data/prices.json` every 60 s and renders exactly
  what it contains (lowest ask, 24h median, sold-24h units, wear breakdown, delta
  vs. the previous read).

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
node scripts/fetch_prices.js        # needs internet; writes data/prices.json
```

Optional env overrides: `STEAM_CURRENCY` (Steam currency id, `1` = USD),
`REQUEST_DELAY_MS` (starting pause between requests, default 400),
`MAX_DELAY_MS` (cap for the adaptive backoff, default 4000),
and `OUT_FILE` (target path — use a `/tmp` path to test without touching the
committed database).

## Contributing

See [AGENTS.md](AGENTS.md) for contributor/agent guidelines: the hard rules
(Steam-only data source, no hardcoded prices, the 90s aesthetic, refresh
intervals), the Steam API quirks, and the sandbox/git gotchas in this
environment.

## Not affiliated with Valve or the Steam Community Market.
