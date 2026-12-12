# Experimental HTML Extraction

This variant uses direct HTML parsing of Steam Community Market search results instead of the `priceoverview` API, to bypass rate-limits affecting API-only endpoints.

## Rationale
Steam applies distinct rate-limit buckets to page loads vs API endpoints. When the API returns 429s (Too Many Requests), HTML search pages often remain accessible.

## Trade-offs
- **Cost**: ~2× the request volume (HTML page size vs JSON) and overhead of DOM-like parsing.
- **Complexity**: Requires a non-fragile HTML parser (we use `cheerio`) to extract price data from specific search result elements.
- **Schema**: Preserves output schema compatibility with `data/prices.json`. Fields unavailable in HTML (e.g. detailed 24h median) are nullified.

## Extraction Logic
- **URL**: `https://steamcommunity.com/market/search?query=<name>&appid=730&showmarket=1&category_730_Exterior[]=tag_WearCategoryX`
- **Fields**:
  - Lowest listed price: Parsed from `.market_listing_price_with_fee`.
  - Volume: Parsed from the listing results (where available).
  - Nullified fields: `lowest_ask_median` (not reliably present in search view).

## Criteria
- **Performance**: Must remain within the ~8.5 minute runtime target.
- **Reliability**: A fetch failure (e.g. >30% unresolved or blocked) must cause the workflow to exit non-zero.
- **Accuracy**: Missing prices must render N/A, never estimated or hardcoded.

## Evaluation
Verified via local mock server mimicking Steam HTML response.
- Test 1: Full price extraction from valid HTML.
- Test 2: Handle 429 page-load response (backoff/carry-forward).
- Test 3: Handle empty-results search (N/A result).
- Verification: Use `scripts/fetch_prices_html.js` with `MOCK_BASE`.
