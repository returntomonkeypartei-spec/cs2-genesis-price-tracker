# CS2 Genesis Terminal — Live Price Tracker

A single-file, static webpage that displays **live prices** for all 17 skins in the
**Sealed Genesis Terminal** (Genesis Collection, CS2 — September 2025 update).

Styled like a late-90s GeoCities / Windows 95 page.

## Architecture

```
CSFloat public API ──(scripts/fetch_prices.js)──► data/prices.json  ◄──(GitHub Actions, every 15 min)
                                                        │
                                                        ▼  (re-read by the browser every 60 s)
                                                 index.html (this page)
```

- **`data/prices.json` is the single database.** The page displays *only* what is
  in that file — no prices are hardcoded and the browser never calls the price
  API directly.
- **`.github/workflows/fetch-prices.yml`** (GitHub Actions, cron `*/15`) fetches
  the [CSFloat public price-list API](https://csfloat.com/api/v1/listings/price-list),
  writes the result to `data/prices.json` and commits it back to `main`. The
  commit is skipped when nothing changed.
- **`index.html`** re-fetches `data/prices.json` every 60 s and renders exactly
  what it contains (lowest ask, listings, wear breakdown, delta vs. the previous
  read).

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

After the first successful deployment, the site is available at:

```
https://returntomonkeypartei-spec.github.io/cs2-genesis-price-tracker/
```

Pages serves `data/prices.json` with the correct same-origin access for the browser.

## Regenerate the database manually

```
node scripts/fetch_prices.js        # needs internet; writes data/prices.json
```

Optional env overrides: `PRICE_LIST_URL` (source endpoint), `OUT_FILE` (target path).

## Not affiliated with Valve or CSFloat.
