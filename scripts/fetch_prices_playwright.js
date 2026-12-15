#!/usr/bin/env node
/*
 * Playwright race lane. The workflow (.github/workflows/fetch-prices.yml)
 * runs two copies of this script in parallel — one on the ubuntu runner
 * pool, one on the windows pool — alongside the bare-HTTP lane
 * (scripts/fetch_prices.js on the same two pools); a judge job
 * (scripts/judge_lanes.js) commits the best of the four (most live cells,
 * then fastest, then fewest 429s). It was the experimental Playwright
 * variant until its 2026-12-15 failure redesign, and is the transport Steam
 * throttles far less than a bare HTTP client (healthy run: 170/170 priced,
 * ~24 429s vs ~131 for the HTTP pool).
 * History of the variant: docs/experimental-playwright.md.
 *
 * Same job, different transport: instead of Node's fetch() loop it drives a
 * headless Chromium (Playwright) through the same public, keyless Steam
 * Community Market endpoint:
 *   https://steamcommunity.com/market/priceoverview/?appid=730&currency=<N>&market_hash_name=<urlencoded>
 *
 * Why: the raw fetch() version sends a custom "genesis-price-tracker" user
 * agent and no cookies from a datacenter runner, which is the exact shape
 * Steam throttles hard (HTTP 429). This variant navigates a real browser tab
 * to each JSON URL, with the browser's default user agent and a persistent
 * cookie jar that carries Steam's session state across all 170 requests —
 * the traffic pattern of an ordinary person browsing the market page in
 * sequence. That is expected to be treated more leniently, and on the GitHub
 * runner it in fact is (see the measured numbers in the status note above).
 *
 * Output contract: identical to the main-branch fetcher.
 *   - data/prices.json:   same top-level fields, same per-skin / per-wear
 *     shape, same stale carry-forward semantics (loadPrevPrices -> carry
 *     unresolved transient failures from the previous prices.json, stamping
 *     `stale_at` = oldest known timestamp; `notFound` names are market state
 *     and are never carried)
 *   - data/history.json:  same hourly-thinned, 30-day-window append
 *   - abort guards (see main()):
 *                          ZERO live prices this run   -> exit 1 (blocked)
 *                          > BLOCK_UNRESOLVED_RATIO unresolved -> exit 1
 *                          any skin with zero lowest prices -> exit 1
 *                          >25% StatTrak-missing -> exit 1
 *     The unresolved ratio is looser than the old 30% on purpose: a throttled
 *     run that prices half the list and carries the rest forward is a better
 *     database than a red run that commits nothing and leaves every price
 *     hours stale. MAX_STALE_HOURS is what stops that looser guard from
 *     quietly shipping ancient numbers: carried values older than the cap
 *     render N/A, and the per-skin guard above then fires.
 *
 * Transport notes (deliberate choice, documented per repo rules):
 *   - ONE browser + ONE context + ONE page for the whole run (not one
 *     context per request): cookies and session state persist across all
 *     navigations, which is the human-browsing signature.
 *   - Each request is a real page.goto() to the JSON URL: Chromium renders
 *     application/json as a plain-text document, exactly like a human
 *     visiting the link. The returned APIResponse gives us status() and
 *     json() without extra network calls.
 *   - Alternative considered: context.request.get() (Playwright's API
 *     request context bound to the page's cookies). It skips rendering, but
 *     page.goto is closer to observed human browsing, so it wins.
 *
 * Usage: node scripts/fetch_prices_playwright.js
 * Env:   OUT_FILE          - override the prices output path
 *        HISTORY_FILE      - override the history output path
 *        STEAM_CURRENCY    - Steam currency id (1 = USD, 3 = EUR, ...)
 *        TEST_SKINS        - path to a skins.json-style array (test harness)
 *        MOCK_BASE         - override the priceoverview base URL (local mock)
 *        REQUEST_DELAY_MS  - base pause between requests (default 800, human-like)
 *        MAX_DELAY_MS      - ceiling for the adaptive 429 backoff (default 3000)
 *        ROUNDS            - retry passes over unresolved names (default 2)
 *        MAX_REQUESTS      - hard cap on HTTP requests per run (default 260)
 *        MAX_RUNTIME_MS    - sweep budget in ms (default 20 min; the run then
 *                            still has time to build and write the database)
 *        BLOCK_UNRESOLVED_RATIO - fail the run above this unresolved share (default 0.8)
 *        MAX_STALE_HOURS   - drop carried prices older than this to N/A (default 48)
 *        HISTORY_DAYS      - how much history to keep (default 30)
 *        METRICS_FILE      - write {requests, rateLimited, elapsed_ms, priced,
 *                            not_found, unresolved} here at run end; the judge
 *                            reads it for its tie-breaks, the fetcher never
 *                            reads it back
 *
 * Exits non-zero when too many names stay unresolved or a skin ends up with
 * no prices at all, so the workflow fails and no broken database is committed.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const ROOT = path.resolve(__dirname, "..");
const SKINS = JSON.parse(
  fs.readFileSync(process.env.TEST_SKINS || path.join(ROOT, "skins.json"), "utf8")
);
const OUT = process.env.OUT_FILE || path.join(ROOT, "data", "prices.json");
const HISTORY_OUT = process.env.HISTORY_FILE || path.join(ROOT, "data", "history.json");
const CURRENCY = process.env.STEAM_CURRENCY || "3"; // 1 = USD, 3 = EUR — the user wants €; override with STEAM_CURRENCY=1 for USD
const CURRENCY_LABEL =
  CURRENCY === "1" ? "USD" : CURRENCY === "3" ? "EUR" : "steam_currency_" + CURRENCY;
const CUR = CURRENCY === "3" ? "€" : CURRENCY === "1" ? "$" : "cur." + CURRENCY + " ";
const BASE_URL = process.env.MOCK_BASE || "https://steamcommunity.com/market/priceoverview/";

/*
 * Pacing: unlike the fetch() fetcher (350 ms, tuned for raw-IP throughput),
 * a human browsing the market page pauses a beat between lookups. Base pause
 * is 800 ms with a random 800–2000 ms spread; the SAME adaptive 429 backoff
 * semantics as main apply on top — a 429 doubles the pause (capped),
 * successes relax it x0.9, and retry rounds cool off between passes.
 */
const MIN_DELAY = Number(process.env.REQUEST_DELAY_MS || 800); // human-like base pause
const MAX_DELAY = Number(process.env.MAX_DELAY_MS || 3000); // backoff cap when throttled
/*
 * Human-like pace window: by default a uniform random 800–2000 ms between
 * requests, like a person browsing the market page. When the base delay is
 * lowered via REQUEST_DELAY_MS (test harnesses), the window scales down
 * proportionally so offline runs stay fast.
 */
function paceWindow() {
  const hi = Math.max(Math.round(MIN_DELAY * 2.5), MIN_DELAY);
  return [MIN_DELAY, hi];
}
const [PACE_MIN, PACE_MAX] = paceWindow();
const ROUNDS = Number(process.env.ROUNDS || 2); // passes over unresolved names (env-override for the test harness)
const COOLDOWN_MS = 10000; // pause between retry rounds
/*
 * Sweep budget. The cron fires every 10 minutes, but a throttled run used to
 * hammer for the FULL 30-minute cap, then fail and commit nothing — while the
 * next queued run started hammering again immediately. That back-to-back
 * ~4 s/request pounding from datacenter IPs is what turned Steam's rate-limit
 * window into a hard blackout (2026-12-15 02:16 UTC run: 194 requests, 194
 * rate-limits, 0 prices). So the budget is both time AND request count, and
 * when either runs out the run finishes cleanly: names not reached this time
 * are carried forward from the previous database (their old `stale_at` /
 * `fetched_at` are kept, which is what makes them go to the FRONT of the
 * queue next run, so with the cron every 10 min every name still refreshes
 * about once an hour).
 */
const MAX_RUNTIME_MS = Number(process.env.MAX_RUNTIME_MS || 20 * 60 * 1000);
const MAX_REQUESTS = Number(process.env.MAX_REQUESTS || 260);
/*
 * Circuit breaker: if Steam answers nothing for this many consecutive 429s
 * before a single success, the runner IP is hard-blocked — more hammering
 * only deepens the block and delays recovery, so stop the sweep early. Once
 * some names ARE live, tolerate a longer storm before bailing (the rest get
 * carried forward and retried next run).
 */
const BLACKOUT_STREAK = 25; // 429s in a row, zero successes -> abort sweep
const STORM_STREAK = 60; // 429s in a row despite earlier successes -> end sweep
const HISTORY_DAYS = Number(process.env.HISTORY_DAYS || 30);
/*
 * How old a carried-forward price may get before we stop trusting it. A
 * carried value older than this is dropped to N/A instead of recycled, so a
 * multi-day blackout cannot quietly pass itself off as live data. At the 10
 * minute cadence a name that keeps failing is retried constantly, so hitting
 * this ceiling means Steam has been unreachable for two full days — the
 * per-skin guard in main() then fails the run loudly.
 */
const MAX_STALE_HOURS = Number(process.env.MAX_STALE_HOURS || 48);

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

/* Steam returns prices as strings such as "1,23 €" or "1.234,56 €". */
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
  if (!t) return null; // no digits: the row simply has no counter -> null, not 0
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Human-like pacing: a uniform random pause in [PACE_MIN, PACE_MAX]
 * (see paceWindow() above). Once 429s push sharedDelay above the human
 * window, the backoff value is used with a 0–30% jitter instead, so we
 * never hammer a throttled endpoint. */
function pace() {
  if (sharedDelay > MIN_DELAY) {
    return sleep(sharedDelay + Math.random() * sharedDelay * 0.3);
  }
  return sleep(PACE_MIN + Math.random() * Math.max(PACE_MAX - PACE_MIN, 0));
}

/*
 * Shared adaptive backoff state, same semantics as main: every 429 doubles
 * the delay (up to a cap, at least MIN_DELAY*2), one short pause, then
 * continue; repeated 429s keep pushing the delay to the cap. Successful
 * responses slowly relax the pacing again.
 */
let sharedDelay = MIN_DELAY;
let requests = 0;
let rateLimited = 0;
/*
 * Sweep-control state (read by queryAll and main):
 *  - throttleStreak: consecutive 429s; any live answer resets it. Past
 *    BLACKOUT_STREAK with no success at all -> `blackout` (hard block); past
 *    STORM_STREAK even with earlier successes -> end the sweep.
 * Either way the run finishes early, carries the unreached names forward,
 * commits, and leaves the IP alone until the next cron tick.
 */
let throttleStreak = 0;
let anySuccess = false;
let blackout = false;
const deadline = Date.now() + MAX_RUNTIME_MS;

async function fetchOne(page, name) {
  if (blackout) return { status: "blocked" };
  if (requests >= MAX_REQUESTS || Date.now() > deadline) return { status: "budget" };
  const url =
    BASE_URL +
    "?appid=730&currency=" + CURRENCY +
    "&market_hash_name=" + encodeURIComponent(name);
  requests++;
  try {
    // Real navigation in the persistent tab: the context's cookies persist
    // across every request, so the whole run looks like sequential browsing.
    const resp = await page.goto(url, { timeout: 20_000 });
    if (resp.status() === 429) {
      rateLimited++;
      throttleStreak++;
      sharedDelay = Math.min(MAX_DELAY, Math.max(sharedDelay * 2, MIN_DELAY * 2));
      const streakCap = anySuccess ? STORM_STREAK : BLACKOUT_STREAK;
      if (throttleStreak >= streakCap) blackout = true;
      // One longer pause, then we continue; repeated 429s keep pushing the
      // shared delay up to the cap, so we still respect sustained throttle.
      await pace();
      return { status: blackout ? "blocked" : "throttled" };
    }
    if (!resp.ok()) return { status: "http", reason: "HTTP " + resp.status() };
    const j = await resp.json();
    if (!j || !j.success) {
      anySuccess = true;
      throttleStreak = 0;
      return { status: "missing" }; // not on the market -> N/A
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
 * Single-worker sequential pass: one tab, one request after another (the
 * human-browsing pattern). Failing names are retried in later rounds after a
 * cool-off, which keeps a transient burst of throttling from turning into a
 * database full of holes — same retry-round structure as main.
 */
async function queryAll(page, names) {
  const hits = new Map(); // name -> parsed {price, median, volume}
  const notFound = new Set();
  let retry = new Set(names);
  let round = 0;

  let stopped = null;
  while (retry.size && round < ROUNDS) {
    round++;
    const next = new Set();
    let i = 0;
    for (const name of retry) {
      i++;
      const res = await fetchOne(page, name);
      if (res.status === "ok") {
        hits.set(name, {
          price: parseMoney(res.data.lowest_price),
          median: parseMoney(res.data.median_price),
          volume: parseVolume(res.data.volume),
        });
      } else if (res.status === "missing") {
        notFound.add(name);
      } else if (res.status === "blocked" || res.status === "budget") {
        // Circuit breaker tripped or the time/request budget is spent: stop
        // the sweep. This name and everything after it stays unresolved and
        // is carried forward — the point is to STOP hammering, not to grind
        // out the list at 4 s per request like the old 30-minute runs did.
        // `unresolved` is recomputed from hits/notFound at the end of the
        // sweep (below), so nothing has to be tracked here; `stopped` makes
        // the outer loop exit and no further names are queried.
        stopped = res.status;
        break;
      } else {
        next.add(name);
      }
      process.stdout.write(
        `\r  round ${round}: ${i}/${retry.size} names (delay ${Math.round(sharedDelay)}ms, ` +
          `${requests}/${MAX_REQUESTS} req)`
      );
      if (stopped) break;
      // Throttled requests already took their (doubled-delay) pause inside
      // fetchOne; only fresh/other requests take the regular inter-request
      // pause, so a 429 never double-paces the sweep.
      if (res.status !== "throttled") await pace();
    }
    if (stopped) break;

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
        (anySuccess ? " (storm — ending sweep, the rest carry forward)"
                    : " with zero successes (hard block — the sweep would only deepen it)")
    );
  } else if (stopped === "budget") {
    console.log(`  ! sweep budget spent (${requests} requests) — the rest carry forward`);
  }
  // unresolved = everything we did not classify. NOT `retry`: on the early-exit
  // path `retry` is the whole round and overlaps `hits`, which used to report
  // e.g. "100 priced, 162 unresolved" out of 170 names.
  const unresolved = names.filter((n) => !hits.has(n) && !notFound.has(n));
  return { hits, notFound, unresolved };
}

/*
 * data/history.json — one snapshot per hourly window, 30 days deep. Same
 * thinning as main: at most one entry per hour, 30-day roll-off.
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
  const prevByBase = new Map();
  if (prevDB) for (const p of prevDB.prices || []) prevByBase.set(p.market_hash_name_base, p);
  const prevFetchedAt = prevDB && prevDB.fetched_at ? prevDB.fetched_at : null;

  const names = [];
  for (const base of SKINS) {
    for (const wear of WEARS) {
      names.push(mhn(base, wear));
      names.push(mhnSt(base, wear));
    }
  }

  /*
   * Freshness-first queueing. When a throttled run hits its request/time
   * budget and stops early, it stops at the END of this list — so without
   * ordering the same tail names would stay stale forever. Sorting by "when
   * was this name last live" (oldest first, never-queried at the front) means
   * every run spends its limited budget on the data that is furthest out of
   * date, so the whole database keeps cycling even when no single run can
   * cover all 170 names.
   */
  const lastLiveMs = (() => {
    const prevAt = prevFetchedAt ? Date.parse(prevFetchedAt) : 0;
    const cache = new Map();
    return (name) => {
      if (cache.has(name)) return cache.get(name);
      let ts = 0; // never answered with a price (or no previous DB) -> query first
      const st = name.startsWith(STATTRAK_PREFIX);
      const rest = st ? name.slice(STATTRAK_PREFIX.length) : name;
      const wear = WEARS.find((w) => rest.endsWith(" (" + w + ")"));
      const base = wear ? rest.slice(0, rest.length - wear.length - 3) : null;
      const item = base ? prevByBase.get(base) : null;
      if (item && wear) {
        const rows = st ? item.st_wears : item.wears;
        const row = (rows || []).find((r) => r && r.wear === wear && r.price != null);
        // stale_at = carried forward (age of the value); otherwise the value
        // was live in the previous run, so it is as old as that run.
        if (row) ts = Date.parse(row.stale_at || "") || prevAt;
      }
      cache.set(name, ts);
      return ts;
    };
  })();
  names.sort((a, b) => lastLiveMs(a) - lastLiveMs(b));

  // One browser, one persistent context, one tab for the WHOLE run. Steam
  // cookies set during the first navigations carry into all later ones.
  const browser = await chromium.launch({ headless: true }).catch((err) => {
    throw new Error(
      "could not launch headless Chromium (" + (err && err.message ? err.message : err) +
        ") — in CI run 'npx playwright install chromium' first"
    );
  });
  const context = await browser.newContext();
  const page = await context.newPage();

  let lookup;
  let notFound;
  let unresolved;
  try {
    const r = await queryAll(page, names);
    lookup = r.hits;
    notFound = r.notFound;
    unresolved = r.unresolved;
  } finally {
    await context.close();
    await browser.close();
  }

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

  /*
   * Abort guards, tuned for the carry-forward design:
   * 1) Nothing live at all this run -> we are hard-blocked; a database made
   *    entirely of recycled values is not worth a commit. Fail loudly (hard
   *    rule 5), stop hammering, and let the next tick retry.
   * 2) A ceiling on unresolved names, but deliberately looser than the old
   *    30%: half a list of live prices plus carry-forward beats a red run
   *    that commits nothing while every price on the page silently rots. The
   *    MAX_STALE_HOURS cap in wearRows() is what stops this looser guard from
   *    shipping ancient numbers: a carried value older than the cap renders
   *    N/A, and the per-skin guard (3) then fires if a skin loses its whole
   *    column to expiry.
   */
  if (lookup.size === 0) {
    throw new Error(
      `Steam returned no live price across ${requests} requests ` +
        `(${rateLimited} rate-limits, ${notFound.size} "not on market") — ` +
        "refusing to commit a database with zero live prices"
    );
  }
  const BLOCK_RATIO = Number(process.env.BLOCK_UNRESOLVED_RATIO || 0.8);
  if (unresolved.length > names.length * BLOCK_RATIO) {
    throw new Error(
      `Steam left ${unresolved.length}/${names.length} names unresolved ` +
        `(over ${Math.round(BLOCK_RATIO * 100)}%, likely blocked) — ` +
        "refusing to write a mostly-stale database"
    );
  }
  console.log(
    `  ${unresolved.length} name(s) unresolved (${Math.round((unresolved.length / names.length) * 100)}% of names) — carried forward from the previous run`
  );

  // One per-wear record per name; `toName` picks the normal or StatTrak variant.
  // Names that failed transiently this run (throttle/timeout) are carried
  // forward from the previous database and stamped `stale_at` — the page then
  // shows them with an age-based fade instead of a hole. Names that Steam
  // answered "no listing" for are market state, not failures, and stay N/A.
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
            // Too old to show as a price: drop it to N/A rather than recycle
            // it forever. If a skin's whole column expires this way, the
            // zero-priced guard in main() fails the run.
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
  if (expiredNames.size) {
    console.log(
      `  ${expiredNames.size} name(s) too old to carry (> ${MAX_STALE_HOURS}h) -> N/A: ` +
        [...expiredNames].slice(0, 6).join(", ") + (expiredNames.size > 6 ? ", ..." : "")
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
  console.error("fetch_prices_playwright failed:", err && err.message ? err.message : err);
  process.exit(1);
});
