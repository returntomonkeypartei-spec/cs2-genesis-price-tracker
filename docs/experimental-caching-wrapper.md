# Experimental: persistent TTL cache in front of the Steam priceoverview API

**Branch:** `feat/fetch-caching-wrapper` — experimental, do NOT merge as-is.
**Files:** `scripts/price_cache.js` (cache module), `scripts/fetch_prices_cached.js`
(a copy of main's fetcher with the cache wired in front of every upstream
request), `.gitignore` (the cache file itself is never committed).

## Why

Steam's `priceoverview` endpoint rate-limits datacenter IPs hard, and the
branch is measured against main's benchmark: a normal main run takes ~8.5 min
and pays for **all 170 names in full every time** — most of which barely
move between consecutive 10-minute ticks. Two observations:

1. **Genesis prices are slow-moving.** A Covert/Classified's low ask
   changes on the order of hours to days, not minutes. Querying every name
   upstream every 10 minutes spends ~80% of the upstream budget re-fetching
   values that haven't moved.
2. **429s are the real cost, not wall-clock time.** Every upstream request
   can be throttled; a name served from a 4-hour-old cache entry costs
   zero 429 exposure.

The variant: a persistent, atomic-write JSON cache (keyed
`<currency>|<market_hash_name>`, default TTL 4 h) sitting in front of every
upstream call. On a warm run the overwhelming majority of names resolve from
cache, and only cache misses (new names, post-TTL expiry, or names that
429'd on a prior run) actually reach Steam. The cache also stores the
legitimate "no live listing" answer as a null-price marker, so dead names
stop hammering Steam every run instead of being re-queried to death.

## What changes vs main

| | main (`fetch_prices.js`) | this branch (`fetch_prices_cached.js`) |
|---|---|---|
| Upstream calls per run | all 170 names | only cache-missed names (a warm run: a handful) |
| 429 exposure | all 170 names every run | only the names actually sent upstream |
| A value's age on the page | always "fresh" (just fetched) | the cache entry's ORIGINAL upstream fetch time is surfaced through the existing `stale_at` mechanism — so the page's existing age fade (`staleOpacity`, solid for the first hour, floors at 30% opacity by 48 h) already degrades a cached value as it approaches TTL, with no page-side changes |
| Output contract | `data/prices.json` / `data/history.json` schema, abort guards (>30% unresolved / any skin with no lowest ask / >25% ST-missing all exit non-zero) | **identical** — the cache only ever stores values that already survived `parseMoney()`; a corrupt cache file degrades to cold (all-miss) behaviour, i.e. exactly main's run |

The 2-worker pool, adaptive shared 429 backoff (`sharedDelay` doubling on
429, capped at `MAX_DELAY_MS`), retry rounds with cool-off, and the 30-minute
runtime budget are all unchanged — the pool now just runs over the
cache-missed list instead of the full 170-name list.

## Configuration

| Env var | Default | Meaning |
|---|---|---|
| `PRICE_CACHE_FILE` | `<repo>/.price_cache.json` | Where the cache lives. A self-hosted runner points this at a persistent volume so warm runs across workflow invocations actually share it. |
| `PRICE_CACHE_TTL_HOURS` | `4` | Freshness window, measured against the entry's ORIGINAL upstream fetch time (not the file's mtime), so a run that copies the file to a fresh runner doesn't accidentally reset the clock. |

On GitHub-hosted runners the cache file is ephemeral (the runner's
filesystem is discarded between runs), so every run starts cold — this
branch's workflow is therefore `workflow_dispatch`-only and the payoff is
realized on a **self-hosted runner with a persistent volume**, or a
residential-IP host running the fetcher on a long-lived machine. The
self-hosted path is deliberately out of scope for this branch's workflow
file (it's a deployment choice, not a code change); the cache module itself
has no assumption about where the file lives.

## Success criteria

Against main's benchmark (~8.5 min, 160–170/170 names priced, 131 429s,
every name paid for in full):

- **Second consecutive dispatch** (same runner, warm cache): the run's own
  summary line should report the vast majority of names "from cache" and a
  small upstream-request count, at equal or better resolved-name coverage
  than main.
- **No regression in the abort guards:** the same three failure conditions
  (unresolved >30%, a skin with zero lowest asks, ST-missing >25%) still
  exit non-zero — the cache must never mask a genuinely broken name by
  serving a stale-but-sensible-looking value in place of it; "no live
  listing" markers are cached too, but a name that 429'd this run is
  *never* cache-rescued — it stays unresolved and re-enters later retry
  rounds exactly like main.

## Merge-to-main checklist (if adopted)

1. Fold `scripts/price_cache.js` + the cache wiring back into
   `scripts/fetch_prices.js` (or keep the two files and have main's
   fetcher call the same module).
2. Re-add the `schedule: */10` trigger and the "Publish site" dispatch step
   to `fetch-prices.yml` (see the comment block at the top of this branch's
   workflow file).
3. Decide where the cache file lives in production (GitHub-hosted runner =
   cold start every run, no payoff; self-hosted persistent volume = full
   payoff) and document that in AGENTS.md.
