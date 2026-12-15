#!/usr/bin/env node
/*
 * Fetches current prices for the CS2 Genesis Terminal skins from the
 * official Steam Community Market and writes them to data/prices.json.
 *
 * This is a first-class lane of the multi-transport fetch race that
 * .github/workflows/fetch-prices.yml runs: several Steam-only lanes — the
 * Playwright variant on two runner pools plus this bare-HTTP fetcher on the
 * same two pools — fetch in parallel, and a judge job (scripts/judge_lanes.js)
 * commits the best one (most live cells, then fastest, then fewest 429s).
 * This lane is the cheap option: no Chromium download, a 2-worker pool, and a
 * small per-run request budget, so it also doubles as the probe lane that
 * shows the judge whether the plain-HTTP pool is throttled at all. A
 * healthy-day winner is usually a Playwright lane; this lane wins on days
 * the browser traffic gets punished.
 *
 * Data source: https://steamcommunity.com/market/priceoverview/
 *   - public endpoint, no API key
 *   - one request per (skin, wear), normal and StatTrak
 *     -> 17 skins x 5 wears x 2 = 170 requests, fetched by a 2-worker pool
 *   - prices in EUR by default (currency=3); Steam reports the lowest asking price,
 *     the 24h median sale price and the 24h sales volume (units sold,
 *     NOT the number of active listings).
 *
 * This script also appends the run's lowest prices to data/history.json so the
 * page can draw 30-day trend sparklines. History is thinned to at most one
 * snapshot per hour and rolled off after HISTORY_DAYS.
 *
 * Usage: node scripts/fetch_prices.js
 * Env:   OUT_FILE          - override the prices output path
 *        HISTORY_FILE      - override the history output path
 *        STEAM_CURRENCY    - Steam currency id (1 = USD, 3 = EUR, ...)
 *        REQUEST_DELAY_MS  - starting pause between requests (default 350)
 *        MAX_DELAY_MS      - cap for the adaptive backoff (default 2500)
 *        ROUNDS            - retry passes over unresolved names (default 4)
 *        MAX_REQUESTS      - hard cap on HTTP requests per run (default 300)
 *        MAX_RUNTIME_MS    - sweep budget in ms (default 20 min)
 *        BLOCK_UNRESOLVED_RATIO - fail the run above this unresolved share
 *                                 (default 0.8, same as the Playwright fetcher)
 *        MAX_STALE_HOURS   - drop carried prices older than this to N/A
 *                             (default 48)
 *        HISTORY_DAYS      - how much history to keep (default 30)
 *        METRICS_FILE      - write {requests, rateLimited, elapsed_ms, priced,
 *                             not_found, unresolved} here after the run, for
 *                             the judge job's tie-breaks
 *
 * Request headers are deliberately browser-shaped and static for the whole
 * run (see BROWSER_HEADERS below): a custom bot user agent with no referer
 * is the exact shape Steam's 429 storms key on, and randomizing the user
 * agent per request is itself a bot signal, so the set is not randomized.
 *
 * Exits non-zero when Steam leaves more than BLOCK_UNRESOLVED_RATIO of the
 * names unresolved, when a skin ends up with no prices at all, or when more
 * than 25% of skins lose StatTrak, so the lane fails and the judge falls
 * back to the other lanes — no broken database is ever committed.
 */
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const SKINS = JSON.parse(fs.readFileSync(path.join(ROOT, "skins.json"), "utf8"));
const OUT = process.env.OUT_FILE || path.join(ROOT, "data", "prices.json");
const HISTORY_OUT = process.env.HISTORY_FILE || path.join(ROOT, "data", "history.json");
const CURRENCY = process.env.STEAM_CURRENCY || "3"; // 1 = USD, 3 = EUR — the user wants €; override with STEAM_CURRENCY=1 for USD
const CURRENCY_LABEL =
  CURRENCY === "1" ? "USD" : CURRENCY === "3" ? "EUR" : "steam_currency_" + CURRENCY;
const CUR = CURRENCY === "3" ? "€" : CURRENCY === "1" ? "$" : "cur." + CURRENCY + " ";
const BASE_URL = "https://steamcommunity.com/market/priceoverview/";

// Pacing tuned for maximum throughput on the GitHub runner: Steam 429s from
// datacenter IPs are expected, so we recover quickly (short pauses, fast re-pace)
// instead of stalling. The sweep budget (MAX_REQUESTS / MAX_RUNTIME_MS) and the
// circuit breaker below stop a hard block early; the guards in main() still
// protect the database when Steam genuinely refuses to serve us.
const MIN_DELAY = Number(process.env.REQUEST_DELAY_MS || 350); // ms between requests
const MAX_DELAY = Number(process.env.MAX_DELAY_MS || 2500);   // pacing cap when throttled
const ROUNDS = Number(process.env.ROUNDS || 4); // passes over unresolved names
const COOLDOWN_MS = 10000; // pause between retry rounds (was 20s)
const MAX_RUNTIME_MS = Number(process.env.MAX_RUNTIME_MS || 20 * 60 * 1000); // sweep budget
const MAX_REQUESTS = Number(process.env.MAX_REQUESTS || 300); // hard cap on requests per run
const HISTORY_DAYS = Number(process.env.HISTORY_DAYS || 30);
/*
 * How old a carried-forward price may get before we stop trusting it (same
 * semantics as the Playwright fetcher): a carried value older than this is
 * dropped to N/A instead of recycled, so a multi-day blackout cannot quietly
 * pass itself off as live data. The per-skin guard in main() then fires for
 * the skins whose whole column expired.
 */
const MAX_STALE_HOURS = Number(process.env.MAX_STALE_HOURS || 48);
const BLOCK_RATIO = Number(process.env.BLOCK_UNRESOLVED_RATIO || 0.8); // fail above this unresolved share
/*
 * Circuit breaker: if Steam answers nothing for this many consecutive 429s
 * before a single success, the runner IP pool is hard-blocked — more
 * hammering only deepens the block and delays recovery, so stop the sweep
 * early and let the names carry forward. Once some names ARE live, tolerate
 * a longer storm before bailing. Same constants as the Playwright fetcher,
 * shared across the 2-worker pool.
 */
const BLACKOUT_STREAK = 25; // 429s in a row, zero successes -> abort sweep
const STORM_STREAK = 60; // 429s in a row despite earlier successes -> end sweep
/*
 * Browser-shaped request headers, held static for the whole run. A custom bot
 * user agent with no referer is the exact shape Steam's 429 storms key on —
 * the old "genesis-price-tracker/1.0" UA took ~5× the 429s of real browser
 * traffic on the same runner pool — while randomizing the UA per request is
 * itself a bot signal. So: one realistic current Chrome desktop UA and the
 * headers a normal market-page visit carries, identical on every request.
 */
const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: "https://steamcommunity.com/market/",
  "Sec-Fetch-Dest": "empty",
  "Sec-Fetch-Mode": "cors",
  "Sec-Fetch-Site": "same-origin",
  "sec-ch-ua": '"Chromium";v="138", "Google Chrome";v="138", "Not)A?Brand";v="99"',
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": '"Windows"',
};

/* Best condition first — the page stacks the columns in this exact order. */
const WEARS = [
  "Factory New",
  "Minimal Wear",
  "Field-Tested",
  "Well-Worn",
  "Battle-Scarred",
];

/*
 * The StatTrak prefix must use the real trademark sign U+2122. The ASCII "TM"
 * and the registered sign are different market hash names and silently return
 * {"success":true} with no price, which looks like "nobody is selling".
 */
const STATTRAK_PREFIX = "StatTrak™ ";

function mhn(base, wear) {
  return base + " (" + wear + ")";
}
function mhnSt(base, wear) {
  return STATTRAK_PREFIX + base + " (" + wear + ")";
}

/* Steam returns prices as strings such as "$1,234.56" or "1,23 €". */
function parseMoney(s) {
  if (s == null) return null;
  const cleaned = String(s).replace(/[^0-9.,]/g, "");
  if (!cleaned) return null;
  // If a dot and comma both exist, the last one is the decimal point.
  // If only one kind of separator is present, we have to decide: Steam
  // prices carry at most two decimal places, so a group of exactly three
  // digits after the last separator is a thousands separator ("1.234 €" or
  // "$1,234"), not a decimal ("1.23" or "1234,56").
  const lastDot = cleaned.lastIndexOf(".");
  const lastComma = cleaned.lastIndexOf(",");
  let normalized = cleaned;
  if (lastDot > -1 && lastComma > -1) {
    if (lastComma > lastDot) {
      // European style: 1.234,56
      normalized = cleaned.replace(/\./g, "").replace(",", ".");
    } else {
      // US style: 1,234.56
      normalized = cleaned.replace(/,/g, "");
    }
  } else if (lastComma > -1) {
    // Comma only: "1234,56" (decimal) vs. "1,234" (thousands separator).
    const group = cleaned.length - lastComma - 1; // digits after the last comma
    normalized = group === 3
      ? cleaned.replace(/,/g, "") // "1,234" -> 1234
      : cleaned.replace(/,/g, "."); // "1234,56" -> 1234.56
  } else if (lastDot > -1) {
    // Dot only: "1.234" (thousands separator, EUR whole thousand) vs. "12.34".
    const group = cleaned.length - lastDot - 1; // digits after the last dot
    normalized = group === 3 ? cleaned.replace(/\./g, "") : cleaned; // "1.234" -> 1234
  }
  const n = Number(normalized);
  return Number.isFinite(n) ? n : null;
}

function parseVolume(s) {
  if (s == null) return null;
  const t = String(s).replace(/[^0-9]/g, "");
  // An empty string is "no sales reported", not "0 sold" — Number("") is 0,
  // which would show a fake 0 in the SOLD 24H column.
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms) => ms + Math.random() * ms * 0.3;

/*
 * Steam throttles priceoverview aggressively from datacenter IPs, so the
 * pacing adapts: every 429 doubles the delay (up to a cap) and we cool off
 * before continuing. Names that keep failing are retried in later rounds
 * after a longer pause, which keeps a transient burst of throttling from
 * turning into a database full of holes.
 */
/*
 * Shared state for the worker pool. Both workers run their own chunk of names
 * sequentially, but they share ONE delay counter: when either worker gets a
 * 429 both workers double their pause (and relax on success), so one worker
 * never hammers Steam while the other is still throttled.
 */
let sharedDelay = MIN_DELAY;
let requests = 0;
let rateLimited = 0;
/*
 * Circuit-breaker state (shared by both workers, mirroring the Playwright
 * fetcher): `throttleStreak` counts consecutive 429s and any live answer
 * (including a "not on market" reply) resets it. Past BLACKOUT_STREAK with
 * zero successes -> `blackout` (hard block: further requests would only
 * deepen it); past STORM_STREAK even with earlier successes -> end the sweep.
 */
let throttleStreak = 0;
let anySuccess = false;
let blackout = false;
const deadline = Date.now() + MAX_RUNTIME_MS;

async function fetchOne(name) {
  if (blackout) return { status: "blocked" };
  if (requests >= MAX_REQUESTS || Date.now() > deadline) return { status: "budget" };
  const url =
    BASE_URL +
    "?appid=730&currency=" + CURRENCY +
    "&market_hash_name=" + encodeURIComponent(name);
  requests++;
  try {
    const r = await fetch(url, {
      headers: BROWSER_HEADERS,
      signal: AbortSignal.timeout(20_000),
    });
    if (r.status === 429) {
      rateLimited++;
      throttleStreak++;
      sharedDelay = Math.min(MAX_DELAY, Math.max(sharedDelay * 2, MIN_DELAY * 2));
      const streakCap = anySuccess ? STORM_STREAK : BLACKOUT_STREAK;
      if (throttleStreak >= streakCap) blackout = true;
      // One short pause, then we continue; repeated 429s keep pushing the
      // shared delay up to the cap, so we still respect sustained throttle.
      await sleep(jitter(sharedDelay));
      return { status: blackout ? "blocked" : "throttled" };
    }
    if (!r.ok) return { status: "http", reason: "HTTP " + r.status };
    const j = await r.json();
    if (!j || !j.success) {
      // "Not on market" is a live answer from Steam, so it clears the streak.
      anySuccess = true;
      throttleStreak = 0;
      return { status: "missing" };
    }
    // Successful responses slowly relax the pacing again.
    anySuccess = true;
    throttleStreak = 0;
    sharedDelay = Math.max(MIN_DELAY, sharedDelay * 0.9);
    return { status: "ok", data: j };
  } catch (err) {
    return { status: "error", reason: err && err.message ? err.message : String(err) };
  }
}

/*
 * 2-worker pool: the name list is split in half and each worker queries its
 * half sequentially (internally, with retry rounds) while the other worker
 * runs in parallel. The delay counter is shared (see above), so a 429 on one
 * side slows both down and a success relaxes both.
 */
async function queryChunk(chunk) {
  const hits = new Map(); // name -> parsed {price, median, volume}
  const notFound = new Set();
  let retry = new Set(chunk);
  let round = 0;

  let timedOut = false;
  let stopped = null; // "blocked" (circuit breaker) or "budget" (request cap)
  while (retry.size && round < ROUNDS) {
    round++;
    const next = new Set();
    let i = 0;
    for (const name of retry) {
      i++;
      const res = await fetchOne(name);
      if (res.status === "ok") {
        hits.set(name, {
          price: parseMoney(res.data.lowest_price),
          median: parseMoney(res.data.median_price),
          volume: parseVolume(res.data.volume),
        });
      } else if (res.status === "missing") {
        notFound.add(name);
      } else if (res.status === "blocked" || res.status === "budget") {
        // The breaker tripped or the request budget is spent: further rounds
        // would only deepen the block / burn more budget, so stop the sweep.
        // Unprocessed names fall out of `hits`/`notFound` below and carry
        // forward like any unresolved name.
        stopped = res.status;
        break;
      } else {
        next.add(name);
      }
      process.stdout.write(
        `\r  round ${round}: ${i}/${retry.size} names (delay ${Math.round(sharedDelay)}ms)`
      );
      if (Date.now() > deadline) {
        console.error("\n  ! time budget exhausted, stopping early");
        // Everything not yet classified is unresolved — without this the
        // summary undercounts a blackout and the abort guard below is blind.
        for (const rest of retry) {
          if (!hits.has(rest) && !notFound.has(rest)) next.add(rest);
        }
        timedOut = true;
        break;
      }
      // Throttled requests already took their (doubled-delay) pause inside
      // fetchOne; only fresh/other requests take the regular inter-request
      // pause, so a 429 never double-pauses the worker.
      if (res.status !== "throttled") await sleep(jitter(sharedDelay));
    }
    if (timedOut) break; // deadline passed: no point cooling off for more rounds
    if (stopped) break; // breaker/budget: no more rounds at all

    if (next.size && round < ROUNDS) {
      sharedDelay = Math.min(MAX_DELAY, Math.max(sharedDelay, MIN_DELAY * 2));
      console.log(`\n  ${next.size} name(s) throttled/failed; cooling off ${COOLDOWN_MS / 1000}s before round ${round + 1}`);
      await sleep(COOLDOWN_MS);
    }
    retry = next;
  }
  process.stdout.write("\n");
  if (stopped === "blocked") {
    console.log(
      `  ! circuit breaker: ${throttleStreak} consecutive rate-limits` +
        (anySuccess
          ? " (storm — ending sweep, the rest carry forward)"
          : " with zero successes (hard block — the sweep would only deepen it)")
    );
  } else if (stopped === "budget") {
    console.log(`  ! sweep budget spent (${requests} requests) — the rest carry forward`);
  }
  // unresolved = everything in this chunk we did not classify. NOT `retry`:
  // on the deadline-exit path `retry` is the whole round and overlaps `hits`,
  // which reported e.g. "100 priced, 162 unresolved" out of 170 names.
  const unresolved = chunk.filter((n) => !hits.has(n) && !notFound.has(n));
  return { hits, notFound, unresolved };
}

async function fetchPool(names) {
  const chunkSize = Math.ceil(names.length / 2);
  const chunks = [names.slice(0, chunkSize), names.slice(chunkSize)];
  const [a, b] = await Promise.all(chunks.map((c) => queryChunk(c)));
  const hits = new Map([...a.hits, ...b.hits]);
  const notFound = new Set([...a.notFound, ...b.notFound]);
  const unresolved = [...a.unresolved, ...b.unresolved];
  return { hits, notFound, unresolved };
}

/*
 * data/history.json — one snapshot per hourly window, 30 days deep. The bot
 * fires more often than the 1-hour window (currently every 10 min), so without
 * thinning the same hour would collect several near-duplicate points. Thinning
 * keeps at most one entry per hour, so a 30-day chart is always ~720 points no
 * matter how often the fetcher runs.
 */
const HISTORY_MAX_POINTS = HISTORY_DAYS * 24;
const HISTORY_WINDOW_MS = 60 * 60 * 1000; // keep at most one entry per hour

function round2(n) {
  return n == null ? null : Math.round(n * 100) / 100;
}

function snapshotOf(now, prices, stPrices) {
  const normal = {};
  const st = {};
  for (const p of prices) normal[p.market_hash_name_base] = round2(p.lowest_ask);
  for (const p of stPrices) st[p.market_hash_name_base] = round2(p.st_lowest_ask);
  return { ts: now.toISOString(), normal, st };
}

function loadHistory() {
  try {
    const j = JSON.parse(fs.readFileSync(HISTORY_OUT, "utf8"));
    const entries = Array.isArray(j.entries) ? j.entries : [];
    return entries.filter((e) => e && e.ts && (e.normal || e.st));
  } catch (err) {
    if (err.code !== "ENOENT") {
      console.warn("  ! existing history unreadable, starting a fresh one:", err.message);
    }
    return [];
  }
}

function appendSnapshot(history, snapshot, pruneBeforeMs) {
  history.push(snapshot);
  history.sort((a, b) => new Date(a.ts) - new Date(b.ts));
  const cutoff = new Date(pruneBeforeMs).toISOString();
  history = history.filter((e) => e.ts >= cutoff);

  const thinned = [];
  for (const e of history) {
    const last = thinned[thinned.length - 1];
    if (last && new Date(e.ts) - new Date(last.ts) < HISTORY_WINDOW_MS) {
      thinned[thinned.length - 1] = e; // same hour: the newer reading wins
    } else {
      thinned.push(e);
    }
  }
  return thinned.slice(-HISTORY_MAX_POINTS);
}

function writeHistory(now, prices, stPrices) {
  const history = appendSnapshot(loadHistory(), snapshotOf(now, prices, stPrices),
    now.getTime() - HISTORY_DAYS * 24 * 60 * 60 * 1000);
  const out = {
    updated_at: now.toISOString(),
    days: HISTORY_DAYS,
    window_hours: 1,
    note:
      "lowest ask per skin (" + CURRENCY_LABEL + "), at most one snapshot per hour; " +
      "normal = unmarked, st = StatTrak™",
    entries: history,
  };
  fs.mkdirSync(path.dirname(HISTORY_OUT), { recursive: true });
  fs.writeFileSync(HISTORY_OUT, JSON.stringify(out, null, 2) + "\n");
  return history.length;
}

/*
 * Stale carry-forward source: the previous data/prices.json (the file at OUT,
 * read before this run overwrites it). No file or a currency mismatch means
 * there is nothing to carry. With OUT_FILE=/tmp (local syntax checks) the
 * previous database simply does not exist, so nothing is carried.
 */
function loadPrevPrices() {
  try {
    const j = JSON.parse(fs.readFileSync(OUT, "utf8"));
    if (j && Array.isArray(j.prices)) {
      if (j.currency && j.currency !== CURRENCY_LABEL) {
        console.warn(
          "  ! previous prices DB is " + j.currency + " but this run is " +
            CURRENCY_LABEL + "; no stale carry-forward (mixing currencies would be wrong)"
        );
        return null;
      }
      return j;
    }
  } catch (err) {
    if (err.code !== "ENOENT") {
      console.warn("  ! previous prices DB unreadable; no stale carry-forward:", err.message);
    }
  }
  return null;
}

async function main() {
  const runStart = Date.now();
  const prevDB = loadPrevPrices();

  const names = [];
  for (const base of SKINS) {
    for (const wear of WEARS) {
      names.push(mhn(base, wear));
      names.push(mhnSt(base, wear));
    }
  }

  const { hits: lookup, notFound, unresolved } = await fetchPool(names);
  console.log(
    `  queried ${names.length} names -> ${lookup.size} priced, ` +
      `${notFound.size} not on market, ${unresolved.length} unresolved, ` +
      `${requests} HTTP requests, ${rateLimited} rate-limits`
  );
  if (notFound.size) {
    console.log(
      `  ${notFound.size} name(s) have no live listing right now: ` +
        [...notFound].slice(0, 6).join(", ") + (notFound.size > 6 ? ", ..." : "")
    );
  }

  // Steam sometimes simply has no listings for a wear of a rare skin; that's
  // fine and renders as N/A. Widespread failures are not fine: they mean we
  // were blocked, and committing that would fill the page with holes.
  if (unresolved.length > names.length * BLOCK_RATIO) {
    throw new Error(
      `Steam left ${unresolved.length}/${names.length} names unresolved ` +
        `(over ${Math.round(BLOCK_RATIO * 100)}% — likely blocked) — refusing to write a partial database`
    );
  } else {
    console.log(
      `  ${unresolved.length} name(s) unresolved (${Math.round((unresolved.length / names.length) * 100)}% of names)`
    );
  }

  // One per-wear record per name; `toName` picks the normal or StatTrak variant.
  // Names that failed transiently this run (throttle/timeout) are carried
  // forward from the previous database and stamped `stale_at` — the page then
  // shows them with an age-based fade instead of a hole. Names that Steam
  // answered "no listing" for are market state, not failures, and stay N/A.
  const prevByBase = new Map();
  if (prevDB) for (const p of prevDB.prices || []) prevByBase.set(p.market_hash_name_base, p);
  const prevFetchedAt = prevDB && prevDB.fetched_at ? prevDB.fetched_at : null;
  const unresolvedSet = new Set(unresolved);
  const carriedNames = new Set();
  const expiredNames = new Set();
  function wearRows(base, toName) {
    const prevItem = prevByBase.get(base) || null;
    const prevSrc = prevItem ? (toName === mhnSt ? prevItem.st_wears : prevItem.wears) : null;
    const prevRows = new Map();
    for (const w of prevSrc || []) if (w && w.wear) prevRows.set(w.wear, w);
    return WEARS.map((wear) => {
      const name = toName(base, wear);
      const e = lookup.get(name);
      if (e) {
        return {
          wear,
          price: e.price,
          price_cents: e.price == null ? null : Math.round(e.price * 100),
          median_price: e.median,
          volume_24h: e.volume,
        };
      }
      if (unresolvedSet.has(name) && prevFetchedAt) {
        const p = prevRows.get(wear);
        if (p && p.price != null) {
          // A previously carried value keeps its original stale_at so the
          // page's age-based fade keeps getting darker across runs; a value
          // that was live in the previous run is as old as that run.
          const staleAt = p.stale_at || prevFetchedAt;
          const ageMs = Date.now() - (Date.parse(staleAt) || 0);
          if (ageMs > MAX_STALE_HOURS * 3600 * 1000) {
            // Past the carry-forward horizon: stop serving it and drop the
            // cell to N/A instead of presenting a days-old price as market
            // truth. The row falls through to the all-null return below.
            expiredNames.add(name);
          } else {
            carriedNames.add(name);
            return {
              wear,
              price: p.price,
              price_cents: p.price_cents != null ? p.price_cents : Math.round(p.price * 100),
              median_price: p.median_price,
              volume_24h: p.volume_24h,
              stale_at: staleAt,
            };
          }
        }
      }
      return { wear, price: null, price_cents: null, median_price: null, volume_24h: null };
    });
  }

  // Lowest ask across any wear that actually has a price. Ties resolve to the
  // best condition, because WEARS is ordered best-first and Array#sort is stable.
  function lowestRow(wears) {
    const priced = wears.filter((w) => w.price != null);
    return [...priced].sort((a, b) => a.price - b.price)[0] || null;
  }

  const prices = SKINS.map((base) => {
    const wears = wearRows(base, mhn);
    const st_wears = wearRows(base, mhnSt);
    const best = lowestRow(wears);
    const stBest = lowestRow(st_wears);

    return {
      market_hash_name_base: base,
      rarity: rarityOf(base),
      lowest_ask: best ? best.price : null,
      lowest_ask_cents: best ? best.price_cents : null,
      lowest_ask_wear: best ? best.wear : null,
      lowest_ask_median: best ? best.median_price : null,
      volume_24h: best ? best.volume_24h : null,
      lowest_stale_at: best ? (best.stale_at || null) : null,
      wears,
      st_lowest_ask: stBest ? stBest.price : null,
      st_lowest_ask_cents: stBest ? stBest.price_cents : null,
      st_lowest_ask_wear: stBest ? stBest.wear : null,
      st_lowest_ask_median: stBest ? stBest.median_price : null,
      st_volume_24h: stBest ? stBest.volume_24h : null,
      st_lowest_stale_at: stBest ? (stBest.stale_at || null) : null,
      st_wears,
    };
  });

  const stPrices = prices.map((p) => ({
    market_hash_name_base: p.market_hash_name_base,
    st_lowest_ask: p.st_lowest_ask,
  }));

  const missing = prices.filter((p) => p.lowest_ask == null);
  if (missing.length) {
    throw new Error(
      "no Steam prices for: " +
        missing.map((m) => m.market_hash_name_base).join(", ") +
        " — refusing to write a broken database"
    );
  }

  /*
   * StatTrak tolerance: some low-liquidity Genesis skins genuinely have no ST
   * listing at all, and one skin losing its only ST listing between runs is
   * normal market noise. A whole batch going dark is the signature of a broken
   * StatTrak name, so that fails loudly instead of shipping an empty column.
   */
  const stMissing = prices.filter((p) => p.st_lowest_ask == null);
  if (stMissing.length > prices.length * 0.25) {
    throw new Error(
      "no StatTrak prices for " + stMissing.length + "/" + prices.length +
        " skins (over a quarter) — the StatTrak™ names are likely wrong; " +
        "refusing to write a half-empty database"
    );
  }
  if (stMissing.length) {
    console.log(
      "  " + stMissing.length + " skin(s) currently have no StatTrak listing: " +
        stMissing.map((m) => m.market_hash_name_base).join(", ")
    );
  }

  const out = {
    fetched_at: new Date().toISOString(),
    source: "https://steamcommunity.com/market/ (Steam Community Market - HTTP)",
    currency: CURRENCY_LABEL,
    volume_note:
      "volume_24h = units sold on the Steam market in the last 24 hours (not active listings)",
    st_note:
      "the st_ fields use StatTrak™ skins; the ™ must be U+2122 or the query returns nothing",
    stale_note:
      "cells carrying a stale_at value are carried forward from the previous " +
      "database because the live query for that name failed this run; the page " +
      "fades them with the age of that stale_at timestamp",
    prices,
  };

  if (carriedNames.size) {
    console.log(
      `  ${carriedNames.size} name(s) carried forward from ${prevFetchedAt} ` +
        `(live fetch failed): ${[...carriedNames].slice(0, 6).join(", ")}` +
        (carriedNames.size > 6 ? ", ..." : "")
    );
  }
  if (expiredNames.size) {
    console.log(
      `  ${expiredNames.size} name(s) too old to carry (> ${MAX_STALE_HOURS}h) -> N/A: ` +
        [...expiredNames].slice(0, 6).join(", ") +
        (expiredNames.size > 6 ? ", ..." : "")
    );
  }

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + "\n");

  // Stamp the snapshot with when the run FINISHED, not when it started — the
  // prices reflect the end of the run, and on a long (throttled) run the two
  // can differ by minutes.
  const historyCount = writeHistory(new Date(), prices, stPrices);

  // The judge (scripts/judge_lanes.js) reads this file for its tie-breaks;
  // the fetcher never reads it back.
  if (process.env.METRICS_FILE) {
    fs.writeFileSync(
      process.env.METRICS_FILE,
      JSON.stringify(
        {
          requests,
          rateLimited,
          elapsed_ms: Date.now() - runStart,
          priced: lookup.size,
          not_found: notFound.size,
          unresolved: unresolved.length,
        },
        null,
        2
      )
    );
  }

  const cheap = [...prices].sort((a, b) => a.lowest_ask - b.lowest_ask)[0];
  const dear = [...prices].sort((a, b) => b.lowest_ask - a.lowest_ask)[0];
  const stCheap = prices
    .filter((p) => p.st_lowest_ask != null)
    .sort((a, b) => a.st_lowest_ask - b.st_lowest_ask)[0];
  console.log(
    `Wrote ${prices.length} skins to ${OUT}` +
      ` · cheapest: ${cheap.market_hash_name_base} ${CUR}${cheap.lowest_ask.toFixed(2)}` +
      ` · dearest: ${dear.market_hash_name_base} ${CUR}${dear.lowest_ask.toFixed(2)}` +
      (stCheap
        ? ` · cheapest ST: ${stCheap.market_hash_name_base} ${CUR}${stCheap.st_lowest_ask.toFixed(2)}`
        : " · no StatTrak listings this run")
  );
  console.log(
    `Appended ${HISTORY_OUT} (${historyCount} snapshot(s) kept, ${HISTORY_DAYS}d window)`
  );
}

/* Rarity tier of each Genesis skin (a static property, not fetched). */
const RARITY = {
  "M4A4 | Full Throttle": "Covert",
  "AK-47 | The Oligarch": "Covert",
  "AWP | Ice Coaled": "Classified",
  "MP7 | Smoking Kills": "Classified",
  "Glock-18 | Mirror Mosaic": "Classified",
  "Nova | Ocular": "Restricted",
  "M4A1-S | Liquidation": "Restricted",
  "Dual Berettas | Angel Eyes": "Restricted",
  "MAC-10 | Cat Fight": "Restricted",
  "UMP-45 | Continuum": "Restricted",
  "SCAR-20 | Caged": "Mil-Spec",
  "AUG | Trigger Discipline": "Mil-Spec",
  "P2000 | Red Wing": "Mil-Spec",
  "MP9 | Broken Record": "Mil-Spec",
  "P250 | Bullfrog": "Mil-Spec",
  "MAG-7 | MAGnitude": "Mil-Spec",
  "MP5-SD | Focus": "Mil-Spec",
};
function rarityOf(base) {
  return RARITY[base] || null;
}

main().catch((err) => {
  console.error("fetch_prices failed:", err && err.message ? err.message : err);
  process.exit(1);
});
