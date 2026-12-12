# Experimental fetcher: realistic browser headers (`fetch_prices_headers.js`)

Branch: `feat/fetch-custom-headers` · Status: **EXPERIMENTAL — do not merge to
main without the steps at the bottom.**

This branch replaces the fetcher's request signature. Everything else — the
2-worker pool, the adaptive shared 429 backoff, the retry rounds, the stale
carry-forward merge, the `history.json` thinning, and the full `data/
prices.json` output schema — is intentionally identical to
`scripts/fetch_prices.js` on `main`. The output is byte-for-byte the same
shape, so the page and the deploy pipeline treat it as a drop-in replacement.

## The problem

Steam's `priceoverview` endpoint rate-limits hard from datacenter IPs and
fingerprint-classes clients. `main`'s fetcher sends a bare
`User-Agent: …genesis-price-tracker/1.0` plus `Accept: application/json` and
nothing else. That is the exact shape of an obvious API bot, and it gets
429-throttled faster than a request that looks like an ordinary browser tab
on `steamcommunity.com`. At the current middle pace we measure ~8.5 min with
**160/170** names priced and **131** 429s — the 10 unresolved names are pure
cost of the bot signature tripping the throttle.

## What Steam actually looks at

We do not have Valve's rulebook; this is an educated model of what an
anti-abuse edge plausibly scores:

- **User-Agent** — the heaviest signal. A named bot UA is a flag on its own;
  a current Chrome-on-Windows UA is neutral.
- **Header completeness & internal consistency** — modern browsers always send
  `Accept`, `Accept-Language`, the `Sec-Ch-Ua*` triplet, `Sec-Fetch-*`,
  `Referer`/`Origin`, and a `Cookie` jar. A request that has a browser UA but
  none of the rest is *more* suspicious than an honest bot, because it is the
  signature of a lazy scraper. The set here is deliberately one-identity
  (one browser, one OS, one language) and kept **internally consistent** —
  the `Sec-Ch-Ua` major version matches the UA's Chrome version,
  `Sec-Ch-Ua-Platform` matches the UA's OS, `Accept-Language` matches the
  market locale. It is **not** randomized across contradictory identities;
  randomization across *consistent* identities is a legitimate anti-flood
  measure but that is deliberately out of scope for this experiment.
- **Cookie presence** — Steam distinguishes a returning session (cookie jar
  with a `sessionid`) from a first-contact anonymous client. The fetcher sends
  an **anonymous, machine-generated** `sessionid=<40 random hex>;
  buildid=<common>` cookie, regenerated per process. It is **not** a user
  login and carries no account data. If this is judged too aggressive, set
  `NO_SESSION_COOKIE=1` and the script omits the `Cookie` header entirely
  (rest of the set unchanged), so we can measure the cookie's contribution in
  isolation.
- **Pacing** — unchanged from main (350 ms base / 2500 ms cap / 10 s
  cooldown), because the experiment's variable is the *signature*, not the
  *speed*. Keeping pacing constant is what makes the 429 comparison valid.

## The header set (exactly what goes on the wire)

```
User-Agent:     Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36
                (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36
Accept:         text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8
Accept-Language:en-US,en;q=0.9
Sec-Ch-Ua:      "Google Chrome";v="153","Chromium";v="153","Not(A:Brand";v="24"
Sec-Ch-Ua-Mobile:?0
Sec-Ch-Ua-Platform: "Windows"
Sec-Fetch-Dest: empty
Sec-Fetch-Mode: cors
Sec-Fetch-Site: same-site
Cache-Control:  no-cache
Referer:        https://steamcommunity.com/market/listings/730/
Origin:         https://steamcommunity.com
Cookie:         sessionid=<40 random hex>; buildid=1568204703   (unless NO_SESSION_COOKIE=1)
```

Rationale for `Sec-Fetch-Site: same-site`: `steamcommunity.com` and the
market API host are on the same registrable site, so a real tab issuing the
call reports `same-site`, not `same-origin`. The per-request `Cache-Control:
no-cache` mirrors what the market UI sends so responses are served live.

## Expected 429 behavior

- **Fewer 429s than main at equal pacing** is the prediction. The throttle
  classifier treats the request as a returning human session on the market
  page, which is lower-risk than a named bot, so the same IP+pace gets a
  higher per-minute budget.
- **Duration should stay ~main's ~8.5 min or slightly better** — same pacing,
  fewer forced cooldown pauses.
- **Resolved names should climb toward 170/170** — fewer unresolved names,
  not faster raw throughput. That is the real win: coverage, not speed.

## Risks / ToS considerations

- **This mimics a browser to evade a rate limit.** That is a deliberate
  trade-off and a Terms-of-Service gray zone: we are not scraping private
  data, not using any account, and the endpoint is public/keyless, but
  *impersonating* a client to get more requests through is closer to
  circumvention than to ordinary automation. The anonymous cookie adds
  "session realism" without identity. This is why the experiment lives on a
  throwaway branch with **manual-only** triggering (no cron, no
  auto-publish), so its blast radius is a handful of human-run fetches, not a
  10-minute bot.
- If Valve flags the runner IP harder than it flags the main fetcher, the
  experiment makes things *worse*, not better — the whole point of the
  success-criteria gate below is that we only promote it if the data says it
  helped.
- The cookie value is randomly generated and never persisted; no one's
  session is reused.

## Success criteria (measured on the GitHub runner, not locally)

Compare a manual run of **this** workflow against `main`'s last few runs,
holding pacing constant:

| Metric | main benchmark | Target for the variant |
|---|---|---|
| 429 count per run | ~131 | clearly fewer (≤ ~60) |
| Run duration | ~8.5 min | ~8.5 min or better |
| Resolved names | ~160/170 | ~170/170 |
| Exit | success | success (all three abort guards still hold) |

Two independent signals (429 ↓ and resolved ↑) pointing the same way is the
bar for "it works"; a single signal is not enough to promote.

## How to evaluate

1. `gh workflow run .github/workflows/fetch-prices.yml` **on this branch**
   (manual dispatch — there is no schedule trigger).
2. Watch the Actions tab; when it reports success, read the fetcher step log:
   note the `queried 170 names -> N priced … X rate-limits` line and the run
   duration.
3. Repeat 2–3 times so a single lucky throttle window doesn't drive the
   decision.
4. Compare against `main`'s same-metric lines from its recent runs (the
   ~8.5 min / 160–170 / 131 429s benchmark above).
5. Confirm the committed `data/prices.json` is schema-identical to main's and
   the stale-carry-forward still works (a deliberately-failed name shows up
   with `stale_at` = the previous run's `fetched_at`).

## If it succeeds — merging to main

1. Fold the header set (and `buildRequestHeaders()`) into
   `scripts/fetch_prices.js` so the site's documented fetcher is the one that
   actually runs.
2. Re-add the `schedule: */10` trigger to `fetch-prices.yml` (the main branch
   is the cron bot; this experimental one deliberately is not).
3. Re-add the "Publish site" dispatch step **and** the `actions: write`
   permission it needs (this branch removed both so it never republishes the
   live site).
4. Decide the cookie policy: keep the anonymous session cookie, or run main
   with `NO_SESSION_COOKIE=1` if the cookie is judged too aggressive.

## If it fails

Delete the branch. `main` is untouched (no cron, no publish, no merged
header code), the live site is unaffected, and nothing to clean up on the
server side because no new schedule was ever registered.
