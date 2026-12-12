#!/usr/bin/env node
/*
 * Fetches current prices for the CS2 Genesis Terminal skins from the
 * official Steam Community Market and writes them to data/prices.json —
 * EXPERIMENTAL variant routed through a persistent TTL cache
 * (scripts/price_cache.js) so that on an every-10-minute schedule the
 * overwhelming majority of names cost zero upstream calls.
 *
 * This script is a copy of scripts/fetch_prices.js (main) with the cache
 * wired in front of every upstream request. It preserves main's output
 * contract exactly: same prices.json schema, same history.json append
 * (hourly thinned, HISTORY_DAYS window), same abort guards
 * (>30% unresolved / any skin with no lowest ask / >25% StatTrak-missing
 * all exit non-zero), same adaptive 429 backoff and 2-worker pool — the
 * pool is now over cache-missed names only, so a healthy run issues ~0
 * upstream requests.
 *
 * Cache behaviour:
 *   - Key:  "<currency>|<market_hash_name>" (a currency change is a miss).
 *   - TTL:  PRICE_CACHE_TTL_HOURS (default 4). Genesis prices move slowly
 *     for most names; 4h cuts upstream requests by >80% at the 10-min
 *     cadence while the site's 60s client refresh keeps the visible data
 *     bounded to hours old.
 *   - A fresh cache hit resolves the name exactly like a live "ok" — it is
 *     NOT unresolved — and the row's stale_at is stamped with the
 *     entry's original upstream fetch time, so the page's existing age
 *     fade (index.html: staleOpacity, solid for the first hour, 30% floor
 *     at 48h) already degrades cached values gracefully as they approach
 *     the TTL. Freshly fetched rows carry no stale_at.
 *   - A "no live listing" answer (success:true, no prices) is also cached,
 *     as a null-price marker, so dead names stop hammering Steam every
 *     run.
 *   - Cache-missed names that 429 / HTTP-fail / error stay unresolved and
 *     get re-queried in later rounds exactly like main — adaptive backoff
 *     still applies to them.
 *   - The cache only ever stores values that survived parseMoney(); a bad
 *     upstream value can never poison the DB, and a corrupt cache file
 *     degrades to cold (all-miss) behaviour, i.e. main's run.
 *
 * Usage: node scripts/fetch_prices_cached.js
 * Env:   OUT_FILE, HISTORY_FILE, STEAM_CURRENCY (default "3"),
 *        REQUEST_DELAY_MS (default 350), MAX_DELAY_MS (default 2500),
 *        ROUNDS (default 4), HISTORY_DAYS (default 30),
 *        TEST_SKINS, MOCK_BASE (harness/test hooks; not used by the bot),
 *        PRICE_CACHE_FILE (default <repo>/.price_cache.json),
 *        PRICE_CACHE_TTL_HOURS (default 4).
 *
 * Exits non-zero on the same guards as fetch_prices.js, so a failing run
 * fails the workflow and no broken database is committed.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { PriceCache } = require("./price_cache");

const ROOT = path.resolve(__dirname, "..");
const SKINS = JSON.parse(
  fs.readFileSync(
    process.env.TEST_SKINS || path.join(ROOT, "skins.json"),
    "utf8"
  )
);
const OUT = process.env.OUT_FILE || path.join(ROOT, "data", "prices.json");
const HISTORY_OUT =
  process.env.HISTORY_FILE || path.join(ROOT, "data", "history.json");
const CURRENCY = process.env.STEAM_CURRENCY || "3"; // 1 = USD, 3 = EUR
const CURRENCY_LABEL =
  CURRENCY === "1"
    ? "USD"
    : CURRENCY === "3"
    ? "EUR"
    : "steam_currency_" + CURRENCY;
const CUR =
  CURRENCY === "3" ? "€" : CURRENCY === "1" ? "$" : "cur." + CURRENCY + " ";
const BASE_URL =
  process.env.MOCK_BASE || "https://steamcommunity.com/market/priceoverview/";

// Same pacing as main — the pool now runs over cache-missed names only, so
// a warm run does very few upstream requests and pacing rarely matters.
const MIN_DELAY = Number(process.env.REQUEST_DELAY_MS || 350); // ms between requests
const MAX_DELAY = Number(process.env.MAX_DELAY_MS || 2500); // pacing cap when throttled
const ROUNDS = Number(process.env.ROUNDS || 4); // how many passes over unresolved names
const COOLDOWN_MS = 10000; // pause between retry rounds
const MAX_RUNTIME_MS = 30 * 60 * 1000; // absolute safety cap; normal runs are seconds
const HISTORY_DAYS = Number(process.env.HISTORY_DAYS || 30);
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) genesis-price-tracker/1.0";

/* Cache: the whole point of this variant. PRICE_CACHE_FILE points at a
 * persistent location — the repo root on GitHub-hosted runners (persisted
 * via actions/cache) or a volume on a self-hosted runner. TTL 4h default:
 * Genesis prices move slowly; see docs/experimental-caching-wrapper.md. */
const CACHE_FILE =
  process.env.PRICE_CACHE_FILE || path.join(ROOT, ".price_cache.json");
const TTL_HOURS = Number(process.env.PRICE_CACHE_TTL_HOURS || 4);
const cache = PriceCache({ file: CACHE_FILE, ttlMs: TTL_HOURS * 3600 * 1000 });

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
  // A trailing comma + two digits with no dot means a European decimal comma.
  // If a dot and comma both exist, we need to decide which is the decimal.
  // Usually, the last one is the decimal.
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
    // Only comma: check if it's decimal
    // If it's 1234,56 or 1,234 (could be thousands)
    // Assume last comma is decimal if only one comma at end
    normalized = cleaned.replace(",", ".");
  } else {
    normalized = cleaned.replace(/,/g, "");
  }
  const n = Number(normalized);
  return Number.isFinite(n) ? n : null;
}

function parseVolume(s) {
  if (s == null) return null;
  const n = Number(String(s).replace(/[^0-9]/g, ""));
  return Number.isFinite(n) ? n : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms) => ms + Math.random() * ms * 0.3;

/*
 * Shared state for the worker pool — identical to main. Both workers run
 * their own chunk sequentially, sharing ONE delay counter: when either
 * worker gets a 429 both double their pause (and relax on success), so
 * one worker never hammers Steam while the other is still throttled.
 */
let sharedDelay = MIN_DELAY;
let requests = 0;
let rateLimited = 0;
let cacheResolved = 0; // names resolved from the cache this run
let upstreamSettled = 0; // names settled by a fresh upstream answer this run
const deadline = Date.now() + MAX_RUNTIME_MS;

async function fetchOne(name) {
  if (Date.now() > deadline) return { status: "timeout" };
  const url =
    BASE_URL +
    "?appid=730&currency=" +
    CURRENCY +
    "&market_hash_name=" +
    encodeURIComponent(name);
  requests++;
  try {
    const r = await fetch(url, {
      headers: {
        Accept: "application/json",
        "User-Agent": USER_AGENT,
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (r.status === 429) {
      rateLimited++;
      sharedDelay = Math.min(
        MAX_DELAY,
        Math.max(sharedDelay * 2, MIN_DELAY * 2)
      );
      // One short pause, then we continue; repeated 429s keep pushing the
      // shared delay up to the cap, so we still respect sustained throttle.
      await sleep(jitter(sharedDelay));
      return { status: "throttled" };
    }
    if (!r.ok) return { status: "http", reason: "HTTP " + r.status };
    const j = await r.json();
    if (!j || !j.success)
      return { status: "missing" }; // not on the market -> N/A
    // Successful responses slowly relax the pacing again.
    sharedDelay = Math.max(MIN_DELAY, sharedDelay * 0.9);
    return { status: "ok", data: j };
  } catch (err) {
    return {
      status: "error",
      reason: err && err.message ? err.message : String(err),
    };
  }
}

/*
 * One chunk for one worker. First pass: every name is checked against the
 * cache; only misses go upstream. Upstream results are written back to the
 * cache (fresh "ok" values AND "no live listing" markers, with the fetch
 * time), so the next run within the TTL pays no upstream cost for them.
 * 429/HTTP-failed misses stay unresolved and re-enter later rounds exactly
 * like main, so adaptive backoff still governs the remaining requests.
 */
async function queryChunk(chunk) {
  const hits = new Map(); // name -> { value: {price, median, volume}, ts }
  const notFound = new Set();
  const cacheBatch = {}; // cacheKey -> { value, ts } for one batch write at the end

  const miss = [];
  for (const name of chunk) {
    const ckey = CURRENCY + "|" + name;
    const cached = cache.get(ckey);
    if (cached) {
      cacheResolved++;
      hits.set(name, { value: cached.value, ts: cached.ts });
      if (cached.value.price == null) notFound.add(name);
    } else {
      miss.push(name);
    }
  }

  let retry = new Set(miss);
  let round = 0;
  let timedOut = false;

  while (retry.size && round < ROUNDS) {
    round++;
    const next = new Set();
    let i = 0;
    for (const name of retry) {
      i++;
      const res = await fetchOne(name);
      if (res.status === "ok" || res.status === "missing") {
        // Both settle the name: "ok" parses the prices, "missing" is the
        // legitimate "no live listing" marker (N/A on the page). Caching
        // the marker stops dead names re-querying Steam every run.
        const value = {
          price: res.status === "ok" ? parseMoney(res.data.lowest_price) : null,
          median: res.status === "ok" ? parseMoney(res.data.median_price) : null,
          volume: res.status === "ok" ? parseVolume(res.data.volume) : null,
        };
        const ts = new Date().toISOString();
        upstreamSettled++;
        if (value.price == null) notFound.add(name);
        hits.set(name, { value, ts });
        cacheBatch[CURRENCY + "|" + name] = { value, ts };
      } else {
        next.add(name); // 429 / HTTP / error / timeout: retry in later rounds
      }
      process.stdout.write(
        `\r  round ${round}: ${i}/${retry.size} names (delay ${Math.round(
          sharedDelay
        )}ms)`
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
      await sleep(jitter(sharedDelay));
    }
    process.stdout.write("\n");
    if (timedOut) break; // deadline passed: no point cooling off for more rounds

    if (next.size && round < ROUNDS) {
      sharedDelay = Math.min(
        MAX_DELAY,
        Math.max(sharedDelay, MIN_DELAY * 2)
      );
      console.log(
        `\n  ${next.size} name(s) throttled/failed; cooling off ${
          COOLDOWN_MS / 1000
        }s before round ${round + 1}`
      );
      await sleep(COOLDOWN_MS);
    }
    retry = next;
  }

  // One atomic write back to the cache for everything this run settled.
  if (Object.keys(cacheBatch).length) cache.setBatch(cacheBatch);

  return { hits, notFound, unresolved: [...retry] };
}

/*
 * 2-worker pool (deliberate — see AGENTS.md): the cache-missed list is split
 * in half and each worker queries its half sequentially (with retry rounds)
 * while the other runs in parallel, sharing the 429 delay counter.
 */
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
 * data/history.json — one snapshot per hourly window, HISTORY_DAYS deep.
 * Identical to main: the bot runs every 10 minutes, so without thinning we
 * would store ~6x the points for no extra shape on a 30-day chart.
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
      console.warn(
        "  ! existing history unreadable, starting a fresh one:",
        err.message
      );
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
  const history = appendSnapshot(
    loadHistory(),
    snapshotOf(now, prices, stPrices),
    now.getTime() - HISTORY_DAYS * 24 * 60 * 60 * 1000
  );
  const out = {
    updated_at: now.toISOString(),
    days: HISTORY_DAYS,
    window_hours: 1,
    note:
      "lowest ask per skin (" +
      CURRENCY_LABEL +
      "), at most one snapshot per hour; normal = unmarked, st = StatTrak™",
    entries: history,
  };
  fs.mkdirSync(path.dirname(HISTORY_OUT), { recursive: true });
  fs.writeFileSync(HISTORY_OUT, JSON.stringify(out, null, 2) + "\n");
  return history.length;
}

/*
 * Stale carry-forward source: the previous data/prices.json (the file at OUT,
 * read before this run overwrites it). No file or a currency mismatch means
 * there is nothing to carry. With OUT_FILE=/tmp the previous database simply
 * does not exist, so nothing is carried.
 */
function loadPrevPrices() {
  try {
    const j = JSON.parse(fs.readFileSync(OUT, "utf8"));
    if (j && Array.isArray(j.prices)) return j;
  } catch (err) {
    if (err.code !== "ENOENT") {
      console.warn(
        "  ! previous prices DB unreadable; no stale carry-forward:",
        err.message
      );
    }
  }
  return null;
}

async function main() {
  const started = new Date();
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
    `  queried ${names.length} names -> ${lookup.size} resolved ` +
      `(${lookup.size - notFound.size} priced, ${notFound.size} not on market; ` +
      `${cacheResolved} from cache, ${upstreamSettled} fetched upstream this run), ` +
      `${unresolved.length} unresolved, ` +
      `${requests} upstream HTTP requests, ${rateLimited} rate-limits`
  );
  if (notFound.size) {
    console.log(
      `  ${notFound.size} name(s) have no live listing right now: ` +
        [...notFound].slice(0, 6).join(", ") +
        (notFound.size > 6 ? ", ..." : "")
    );
  }

  // Steam sometimes simply has no listings for a wear of a rare skin; that's
  // fine and renders as N/A. Widespread failures are not fine: they mean we
  // were blocked, and committing that would fill the page with holes.
  if (unresolved.length > names.length * 0.3) {
    throw new Error(
      `Steam left ${unresolved.length}/${names.length} names unresolved ` +
        `(likely blocked) — refusing to write a partial database`
    );
  } else {
    console.log(
      `  ${unresolved.length} name(s) unresolved (${Math.round(
        (unresolved.length / names.length) * 100
      )}% of names)`
    );
  }

  // One per-wear record per name; `toName` picks the normal or StatTrak
  // variant. Same as main, plus: a value resolved from the cache stamps
  // `stale_at` with the cache entry's ORIGINAL upstream fetch time. The
  // page's age-based fade (index.html staleOpacity) is a no-op for values
  // newer than one hour and only gradually dims older ones, so a cache hit
  // from 3h ago already renders slightly faded — exactly the graceful
  // degradation the cache is meant to provide. Freshly fetched rows carry
  // no stale_at, matching main. Names that failed this run and were carried
  // forward from the previous database keep the previous DB's main behaviour.
  const prevByBase = new Map();
  if (prevDB)
    for (const p of prevDB.prices || []) prevByBase.set(p.market_hash_name_base, p);
  const prevFetchedAt = prevDB && prevDB.fetched_at ? prevDB.fetched_at : null;
  const unresolvedSet = new Set(unresolved);
  const carriedNames = new Set();
  function wearRows(base, toName) {
    const prevItem = prevByBase.get(base) || null;
    const prevSrc = prevItem
      ? toName === mhnSt
        ? prevItem.st_wears
        : prevItem.wears
      : null;
    const prevRows = new Map();
    for (const w of prevSrc || []) if (w && w.wear) prevRows.set(w.wear, w);
    return WEARS.map((wear) => {
      const name = toName(base, wear);
      const hit = lookup.get(name);
      if (hit) {
        const row = {
          wear,
          price: hit.value.price,
          price_cents:
            hit.value.price == null ? null : Math.round(hit.value.price * 100),
          median_price: hit.value.median,
          volume_24h: hit.value.volume,
        };
        // A cached value surfaces its original upstream fetch time through
        // the existing stale_at mechanism: the page's fade already degrades
        // it as it ages toward the TTL. (Fresh upstream values have ts ==
        // now and would fade to full opacity anyway; we only stamp when the
        // entry is actually older than this run by more than the fade's
        // 1-hour solid window, so healthy runs stay visually identical to
        // main's output.)
        if (hit.ts && Date.parse(hit.ts) < Date.now() - 3600 * 1000) {
          row.stale_at = hit.ts;
        }
        return row;
      }
      if (unresolvedSet.has(name) && prevFetchedAt) {
        const p = prevRows.get(wear);
        if (p && p.price != null) {
          carriedNames.add(name);
          // A previously carried value keeps its original stale_at so the
          // page's age-based fade keeps getting darker across runs; a value
          // that was live in the previous run is as old as that run.
          const staleAt = p.stale_at || prevFetchedAt;
          return {
            wear,
            price: p.price,
            price_cents:
              p.price_cents != null ? p.price_cents : Math.round(p.price * 100),
            median_price: p.median_price,
            volume_24h: p.volume_24h,
            stale_at: staleAt,
          };
        }
      }
      return {
        wear,
        price: null,
        price_cents: null,
        median_price: null,
        volume_24h: null,
      };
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
      lowest_stale_at: best ? best.stale_at || null : null,
      wears,
      st_lowest_ask: stBest ? stBest.price : null,
      st_lowest_ask_cents: stBest ? stBest.price_cents : null,
      st_lowest_ask_wear: stBest ? stBest.wear : null,
      st_lowest_ask_median: stBest ? stBest.median_price : null,
      st_volume_24h: stBest ? stBest.volume_24h : null,
      st_lowest_stale_at: stBest ? stBest.stale_at || null : null,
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
      "no StatTrak prices for " +
        stMissing.length +
        "/" +
        prices.length +
        " skins (over a quarter) — the StatTrak™ names are likely wrong; " +
        "refusing to write a half-empty database"
    );
  }
  if (stMissing.length) {
    console.log(
      "  " +
        stMissing.length +
        " skin(s) currently have no StatTrak listing: " +
        stMissing.map((m) => m.market_hash_name_base).join(", ")
    );
  }

  const out = {
    fetched_at: new Date().toISOString(),
    source: "https://steamcommunity.com/market/ (Steam Community Market)",
    currency: CURRENCY_LABEL,
    volume_note:
      "volume_24h = units sold on the Steam market in the last 24 hours (not active listings)",
    st_note:
      "the st_ fields use StatTrak™ skins; the ™ must be U+2122 or the query returns nothing",
    stale_note:
      "cells carrying a stale_at value are either carried forward from the " +
      "previous database because the live query for that name failed this " +
      "run, or served from the TTL cache with their original upstream fetch " +
      "time; the page fades them with the age of that stale_at timestamp",
    prices,
  };

  if (carriedNames.size) {
    console.log(
      `  ${carriedNames.size} name(s) carried forward from ${prevFetchedAt} ` +
        `(live fetch failed): ${[...carriedNames].slice(0, 6).join(", ")}` +
        (carriedNames.size > 6 ? ", ..." : "")
    );
  }

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + "\n");

  const historyCount = writeHistory(started, prices, stPrices);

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
  console.error("fetch_prices_cached failed:", err.message || err);
  process.exit(1);
});
