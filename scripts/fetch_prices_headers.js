#!/usr/bin/env node
/*
 * EXPERIMENTAL VARIANT of scripts/fetch_prices.js (kept as the canonical
 * main-branch fetcher for reference).
 *
 * Same request loop, same 2-worker pool, same adaptive shared 429 backoff,
 * same output contract (data/prices.json + data/history.json), and the SAME
 * abort guards as main:
 *   - more than 30% of names unresolved  -> exit 1 (likely blocked)
 *   - any skin with zero lowest prices    -> exit 1 (broken database)
 *   - more than 25% of skins ST-missing   -> exit 1 (StatTrak names broken)
 *
 * The one difference: every request carries a full, self-consistent
 * Chrome-on-Windows browser header set instead of the bare bot-like UA that
 * main sends ("genesis-price-tracker/1.0"). See the header block below for
 * why each header matters to Steam's fingerprinting, and
 * docs/experimental-custom-headers.md for the experiment's rationale,
 * success criteria and how to evaluate it.
 *
 * Usage: node scripts/fetch_prices_headers.js
 * Env:   OUT_FILE            - override the prices output path
 *        HISTORY_FILE        - override the history output path
 *        STEAM_CURRENCY      - Steam currency id (1 = USD, 3 = EUR, ...)
 *        TEST_SKINS         - alternative skins.json to load (harness use)
 *        MOCK_BASE           - alternative base URL for priceoverview (harness use)
 *        REQUEST_DELAY_MS    - starting pause between requests (default 350)
 *        MAX_DELAY_MS        - cap for the adaptive backoff (default 2500)
 *        ROUNDS              - retry passes over unresolved names (default 4)
 *        HISTORY_DAYS        - how much history to keep (default 30)
 *        NO_SESSION_COOKIE   - "1" omits the Cookie header (see below)
 *
 * Exits non-zero when Steam leaves too many names unresolved or a skin ends
 * up with no prices at all, so the workflow fails and no broken database is
 * committed.
 */
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const SKINS = JSON.parse(fs.readFileSync(process.env.TEST_SKINS || path.join(ROOT, "skins.json"), "utf8"));
const OUT = process.env.OUT_FILE || path.join(ROOT, "data", "prices.json");
const HISTORY_OUT = process.env.HISTORY_FILE || path.join(ROOT, "data", "history.json");
const CURRENCY = process.env.STEAM_CURRENCY || "3"; // 1 = USD, 3 = EUR — the user wants €; override with STEAM_CURRENCY=1 for USD
const CURRENCY_LABEL =
  CURRENCY === "1" ? "USD" : CURRENCY === "3" ? "EUR" : "steam_currency_" + CURRENCY;
const CUR = CURRENCY === "3" ? "€" : CURRENCY === "1" ? "$" : "cur." + CURRENCY + " ";
const BASE_URL = process.env.MOCK_BASE || "https://steamcommunity.com/market/priceoverview/";

/*
 * Browser header set — WHY each header is here
 * ==========================
 *
 * Steam rate-limits per IP and fingerprints clients: a request with a bare
 * bot User-Agent and no other context gets 429s far faster than one that
 * looks like an ordinary browser tab browsing steamcommunity.com. The set
 * below mimics a Chrome-on-Windows tab that is currently on the CS2 market
 * listings page and issues the priceoverview call the way the market UI
 * would. It is deliberately INTERNALLY CONSISTENT — one browser (Chrome),
 * one OS (Windows), one language (en-US) — because a contradictory mix
 * (e.g. a Mac UA with a Windows Sec-Ch-Ua-Platform) is itself a bot signal.
 * Do NOT randomize across contradictory identities: consistency is the
 * whole point.
 *
 *   User-Agent     — a real, current Chrome-on-Windows UA. This is the
 *                    single most weighted fingerprint signal; main's
 *                    "genesis-price-tracker/1.0" is flagged instantly.
 *   Accept         — the browser default Accept (html/xhtml/xml/avif/webp),
 *                    exactly what a Chrome tab sends; a bare
 *                    "application/json" is a strong API-client tell.
 *   Accept-Language — en-US matches the English market UI and the Sec-Fetch
 *                    identity; mismatched locales trip heuristic filters.
 *   Sec-Ch-Ua / -Mobile / -Platform — the Client Hints triplet. Modern
 *                    browsers send these and Steam's edge can verify the
 *                    triplet agrees with the UA (same major version, same
 *                    platform). They must match the UA above.
 *   Sec-Fetch-Dest/Mode/Site — sent by every modern browser fetch.
 *                    "empty" + "cors" + "same-site" is exactly the shape of a
 *                    JSON call from a steamcommunity.com page to its own
 *                    market API; a client that omits them looks pre-browser.
 *   Referer/Origin — the request arrives as if the user is on the CS2
 *                    (appid 730) market listings page, which is the context
 *                    a real visitor generating priceoverview traffic would
 *                    have.
 *   Cache-Control: no-cache — small per-request addition asking the path to
 *                    serve live data, as the market UI does; costs nothing.
 *
 * Cookie (anonymous, machine-generated session cookie)
 *   Steam treats cookie-bearing clients differently from anonymous ones:
 *   a returning session with a sessionid looks like a person who has the
 *   market open in a tab, not a first-contact bot. The value below is
 *   ANONYMOUS — a random 40-hex sessionid plus a common buildid — NOT a
 *   user login, and it is regenerated for every process (never reused
 *   across runs, never taken from anyone's account). The `buildid` is a
 *   plausible common Steam-side value, not tied to any identity.
 *   IF THIS IS JUDGED TOO AGGRESSIVE, run with NO_SESSION_COOKIE=1 and the
 *   script omits the Cookie header entirely (same UA + sec-fetch set).
 */
const SEC_CH_UA_VERSION = "153"; // keep in lockstep with the UA below
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Chrome/" + SEC_CH_UA_VERSION + ".0.0.0 Safari/537.36";
const SEC_CH_UA =
  '"Google Chrome";v="' + SEC_CH_UA_VERSION + '", ' +
  '"Chromium";v="' + SEC_CH_UA_VERSION + '", "Not(A:Brand";v="24"';
const ACCEPT =
  "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8";

const SESSION_COOKIE =
  process.env.NO_SESSION_COOKIE === "1"
    ? null
    : "sessionid=" + crypto.randomBytes(20).toString("hex") + "; buildid=1568204703";

function buildRequestHeaders() {
  const headers = {
    "User-Agent": USER_AGENT,
    Accept: ACCEPT,
    "Accept-Language": "en-US,en;q=0.9",
    "Sec-Ch-Ua": SEC_CH_UA,
    "Sec-Ch-Ua-Mobile": "?0",
    "Sec-Ch-Ua-Platform": '"Windows"',
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-site",
    "Cache-Control": "no-cache",
    Referer: "https://steamcommunity.com/market/listings/730/",
    Origin: "https://steamcommunity.com",
  };
  if (SESSION_COOKIE) headers["Cookie"] = SESSION_COOKIE;
  return headers;
}

// Pacing tuned for maximum throughput on the GitHub runner: Steam 429s from
// datacenter IPs are expected, so we recover quickly (short pauses, fast re-pace)
// instead of stalling. The unresolved thresholds in main() still protect the
// database when Steam genuinely refuses to serve us.
const MIN_DELAY = Number(process.env.REQUEST_DELAY_MS || 350); // ms between requests
const MAX_DELAY = Number(process.env.MAX_DELAY_MS || 2500);   // pacing cap when throttled
const ROUNDS = Number(process.env.ROUNDS || 4); // how many passes over unresolved names
const COOLDOWN_MS = 10000; // pause between retry rounds (was 20s)
const MAX_RUNTIME_MS = 30 * 60 * 1000; // absolute safety cap only; normal runs are a few minutes
const HISTORY_DAYS = Number(process.env.HISTORY_DAYS || 30);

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
const deadline = Date.now() + MAX_RUNTIME_MS;

async function fetchOne(name) {
  if (Date.now() > deadline) return { status: "timeout" };
  const url =
    BASE_URL +
    "?appid=730&currency=" + CURRENCY +
    "&market_hash_name=" + encodeURIComponent(name);
  requests++;
  try {
    const r = await fetch(url, {
      headers: buildRequestHeaders(), // same identity every request (see header block above)
      signal: AbortSignal.timeout(20_000),
    });
    if (r.status === 429) {
      rateLimited++;
      sharedDelay = Math.min(MAX_DELAY, Math.max(sharedDelay * 2, MIN_DELAY * 2));
      // One short pause, then we continue; repeated 429s keep pushing the
      // shared delay up to the cap, so we still respect sustained throttle.
      await sleep(jitter(sharedDelay));
      return { status: "throttled" };
    }
    if (!r.ok) return { status: "http", reason: "HTTP " + r.status };
    const j = await r.json();
    if (!j || !j.success) return { status: "missing" }; // not on the market -> N/A
    // Successful responses slowly relax the pacing again.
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
      await sleep(jitter(sharedDelay));
    }
    if (timedOut) break; // deadline passed: no point cooling off for more rounds

    if (next.size && round < ROUNDS) {
      sharedDelay = Math.min(MAX_DELAY, Math.max(sharedDelay, MIN_DELAY * 2));
      console.log(`\n  ${next.size} name(s) throttled/failed; cooling off ${COOLDOWN_MS / 1000}s before round ${round + 1}`);
      await sleep(COOLDOWN_MS);
    }
    retry = next;
  }
  process.stdout.write("\n");
  return { hits, notFound, unresolved: [...retry] };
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
 * data/history.json — one snapshot per hourly window, 30 days deep. The bot runs
 * every 5 minutes, so without thinning we would store twelve times the points for
 * no extra shape on a 30-day chart.
 */
const HISTORY_MAX_POINTS = HISTORY_DAYS * 24;
const HISTORY_WINDOW_MS = 60 * 60 * 1000; // keep at most one entry per hour

function round2(n) {
  return n == null ? null : Math.round(n * 100) / 100;
}
function lowestOf(arr) {
  const v = arr.filter((n) => n != null);
  return v.length ? Math.min(...v) : null;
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
    if (j && Array.isArray(j.prices)) return j;
  } catch (err) {
    if (err.code !== "ENOENT") {
      console.warn("  ! previous prices DB unreadable; no stale carry-forward:", err.message);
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
  if (unresolved.length > names.length * 0.3) {
    throw new Error(
      `Steam left ${unresolved.length}/${names.length} names unresolved ` +
        `(likely blocked) — refusing to write a partial database`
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
          carriedNames.add(name);
          // A previously carried value keeps its original stale_at so the
          // page's age-based fade keeps getting darker across runs; a value
          // that was live in the previous run is as old as that run.
          const staleAt = p.stale_at || prevFetchedAt;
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
    source: "https://steamcommunity.com/market/ (Steam Community Market)",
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
  console.error("fetch_prices_headers failed:", err && err.message ? err.message : err);
  process.exit(1);
});
