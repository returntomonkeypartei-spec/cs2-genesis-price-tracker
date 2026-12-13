#!/usr/bin/env node
/*
 * Experimental HTML-variant fetcher for the CS2 Genesis Terminal skins.
 *
 * Instead of the JSON priceoverview endpoint used by scripts/fetch_prices.js,
 * this script scrapes the Steam Community Market *search* pages
 * (https://steamcommunity.com/market/search/...) and extracts the lowest
 * listed sell-order price per (skin, wear) from the rendered result rows.
 *
 * Rationale: Steam applies separate rate-limit buckets to HTML page loads vs
 * API endpoints, so when the JSON endpoint is being 429'd the search pages
 * may still go through. The cost is ~2x the request volume (full HTML pages
 * instead of small JSON bodies) plus per-field DOM parsing.
 *
 * One request per (skin, wear), normal and StatTrak
 *   -> 17 skins x 5 wears x 2 = 170 requests, fetched by a 2-worker pool
 * with the same adaptive 429 backoff, retry rounds and abort guards as the
 * main fetcher. An HTTP 429 or a Steam rate-limit *page body* is treated as
 * a 429 and backs off.
 *
 * Field mapping (see docs/experimental-html-extraction.md):
 *   - price        -> lowest listed sell order (min across result rows)
 *   - volume_24h   -> 24h units sold *only if the page actually shows a sold
 *                     counter for the row* (search pages normally do not;
 *                     rows show active listings, which is NOT the same thing,
 *                     so this is usually null and is never estimated)
 *   - median_price -> not present in search results; always null
 *
 * Output schema of data/prices.json stays field-compatible with the main
 * fetcher (additive-only); index.html consumes it unchanged.
 *
 * Usage: node scripts/fetch_prices_html.js
 * Env:   OUT_FILE          - override the prices output path
 *        HISTORY_FILE      - override the history output path
 *        STEAM_CURRENCY    - Steam currency id (1 = USD, 3 = EUR, ...)
 *        REQUEST_DELAY_MS  - starting pause between requests (default 350)
 *        MAX_DELAY_MS      - cap for the adaptive backoff (default 2500)
 *        HISTORY_DAYS      - how much history to keep (default 30)
 *        ROUNDS            - retry passes over unresolved items (default 4)
 *        TEST_SKINS        - comma-separated skin base names to limit the run
 *        MOCK_BASE         - point requests at a local HTML mock server
 *                            (harness only; never used against real Steam)
 *
 * Exits non-zero when Steam leaves too many names unresolved or a skin ends
 * up with no prices at all, so the workflow fails and no broken database is
 * committed.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const cheerio = require("cheerio");

const ROOT = path.resolve(__dirname, "..");
const SKINS = JSON.parse(fs.readFileSync(path.join(ROOT, "skins.json"), "utf8"));
const OUT = process.env.OUT_FILE || path.join(ROOT, "data", "prices.json");
const HISTORY_OUT = process.env.HISTORY_FILE || path.join(ROOT, "data", "history.json");
const CURRENCY = process.env.STEAM_CURRENCY || "3"; // 1 = USD, 3 = EUR — the user wants €; override with STEAM_CURRENCY=1 for USD
const CURRENCY_LABEL =
  CURRENCY === "1" ? "USD" : CURRENCY === "3" ? "EUR" : "steam_currency_" + CURRENCY;
const CUR = CURRENCY === "3" ? "€" : CURRENCY === "1" ? "$" : "cur." + CURRENCY + " ";
const MOCK_BASE = process.env.MOCK_BASE || null;

// TEST_SKINS: harness/test override — run only the named base skins.
const SKIN_SET = SKINS;
const TEST_SKINS = (process.env.TEST_SKINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const RUN_SKINS = TEST_SKINS.length
  ? SKIN_SET.filter((s) => TEST_SKINS.includes(s))
  : SKIN_SET;

// Pacing mirrors the main fetcher (350ms base, 2500ms cap) — page loads are
// heavier than JSON responses, so a slightly slower default would also be
// defensible; keep main's values until a real run justifies tuning.
const MIN_DELAY = Number(process.env.REQUEST_DELAY_MS || 350); // ms between requests
const MAX_DELAY = Number(process.env.MAX_DELAY_MS || 2500);   // pacing cap when throttled
const ROUNDS = Number(process.env.ROUNDS || 4);               // retry passes over unresolved items
const COOLDOWN_MS = Number(process.env.COOLDOWN_MS || 10000); // pause between retry rounds
const MAX_RUNTIME_MS = Number(process.env.MAX_RUNTIME_MS || 30 * 60 * 1000); // absolute safety cap only
const HISTORY_DAYS = Number(process.env.HISTORY_DAYS || 30);
/*
 * Browser-like headers: a human doing these searches sends a real browser
 * UA, standard Accept headers and a Referer from the market page. Mirroring
 * that is the point of the HTML variant — a bot UA on a page load draws
 * different (stricter) treatment than the same UA on the API endpoint.
 */
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const PAGE_HEADERS = {
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.5",
  Referer: "https://steamcommunity.com/market/",
  "User-Agent": USER_AGENT,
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
 * Steam's market search exposes wear as a tag filter:
 *   category_730_Exterior[] = tag_WearCategory0..4
 * in the same order as WEARS above.
 */
const WEAR_TAG = {
  "Factory New": "tag_WearCategory0",
  "Minimal Wear": "tag_WearCategory1",
  "Field-Tested": "tag_WearCategory2",
  "Well-Worn": "tag_WearCategory3",
  "Battle-Scarred": "tag_WearCategory4",
};

/*
 * The StatTrak prefix must use the real trademark sign U+2122 — same gotcha
 * as the main fetcher. For the search-page variant the StatTrak filter is the
 * `stattrak=1` checkbox param, which restricts results to StatTrak items.
 */
const STATTRAK_PREFIX = "StatTrak™ ";

function mhn(base, wear) {
  return base + " (" + wear + ")";
}
function mhnSt(base, wear) {
  return STATTRAK_PREFIX + base + " (" + wear + ")";
}

/* Prices arrive as text such as "$1,234.56" or "1.234,56 €" — same semantics
 * as the main fetcher's parseMoney(): strip the currency symbol per the
 * currency param, keep the numeric value. */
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
    // Only commas: "1234,56" is a decimal comma, but a comma followed by
    // exactly-three-digit groups throughout ("1,234", "12,345") is a
    // thousands grouping — reading that as a decimal is a 1000x error, so
    // detect the grouping shape and strip instead of converting to decimal.
    if (/^\d{1,3}(?:,\d{3})+$/.test(cleaned)) {
      normalized = cleaned.replace(/,/g, "");
    } else {
      normalized = cleaned.replace(",", ".");
    }
  } else {
    // Only dots: "12.34" is a decimal point, but the de-DE thousands shape
    // "1.234" / "1.234.567" must not be read as 1.234 (a 1000x error).
    if (/^\d{1,3}(?:\.\d{3})+$/.test(cleaned)) {
      normalized = cleaned.replace(/\./g, "");
    } else {
      normalized = cleaned;
    }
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
const jitter = (ms) => ms + Math.random() * ms * 0.3;

/*
 * Shared state for the worker pool (same design as the main fetcher): both
 * workers share ONE delay counter, so a 429 on one side slows both down and
 * a success relaxes both. Steam throttles page loads from datacenter IPs
 * too — an HTTP 429 or a rate-limit *page body* is treated as a 429.
 */
let sharedDelay = MIN_DELAY;
let requests = 0;
let rateLimited = 0;
const deadline = Date.now() + MAX_RUNTIME_MS;

/*
 * Build the search URL. Real Steam shape:
 *   https://steamcommunity.com/market/search?query=<base>&appid=730&showmarket=1
 *     &currency=<C>&category_730_Exterior[]=<wearTag>
 *     &sort_column=price&sort_dir=asc[&stattrak=1]
 * Sorting by price ascending puts the lowest listing first; we still take
 * the min across all matching rows so the sort is not load-bearing.
 * With MOCK_BASE the URL targets the local harness instead.
 */
function searchUrl(base, wear, isSt) {
  if (MOCK_BASE) {
    return (
      MOCK_BASE.replace(/\/$/, "") +
      "/market/search?query=" + encodeURIComponent(base) +
      "&wear=" + encodeURIComponent(wear) +
      "&st=" + (isSt ? "1" : "0")
    );
  }
  return (
    "https://steamcommunity.com/market/search?query=" + encodeURIComponent(base) +
    "&appid=730&showmarket=1&currency=" + CURRENCY +
    "&category_730_Exterior[]=" + WEAR_TAG[wear] +
    "&sort_column=price&sort_dir=asc" +
    (isSt ? "&stattrak=1" : "")
  );
}

/*
 * Parse one search-results page for a single (base, wear[, stattrak]) query.
 *
 * Real Steam market pages (inventory and search variants) render result rows
 * as <tr> inside #market_search_result_table, with the listing name in a
 * .market_listing_name cell and the price nested inside a
 * .market_listing_price_with_fee wrapper (the price itself is
 * .market_list_price / .market_listing_price, followed by a .market_listing_fee
 * "(…)" fee annotation). Selectors below cover the real inventory classes
 * plus a few known legacy/alternate class names, so a class rename on one
 * side does not silently break parsing: an unrecognized page yields "missing"
 * (no row matches the expected name) rather than a wrong price. A single
 * missing item is market state (delisted -> N/A); the >30% not-found abort
 * guard in main() then turns a *widespread* zero-row result — the signature
 * of a markup drift, a throttle body the regex missed, or client-rendered
 * results — into a failed run instead of an all-holes database.
 *
 * Each result row shows its full market hash name (wear in parens, StatTrak
 * prefix when ST) and the lowest listed price. We only accept a price when a
 * row's name matches the expected market hash name exactly — otherwise the
 * query leaked to a neighbouring item and we would be reporting somebody
 * else's price, which is worse than an N/A cell. Active-listings counts are
 * NOT volume_24h (24h units sold) and are deliberately not mapped to it.
 */
function parseSearchPage(html, expectedName) {
  // A Steam rate-limit page body is a 200-ish HTML document that says
  // "Rate Exceeded." — treat it exactly like an HTTP 429.
  if (/Rate\s*Exceeded|too many requests/i.test(html)) {
    return { status: "throttled" };
  }
  const $ = cheerio.load(html);
  const rows = $(
    "#market_search_result_table table tr, table.market_listing_table tr, " +
    ".market_listing_row, .market_search_result_row, tr.market_row, " +
    "#market_search_result_table tr"
  );
  let price = null;
  let volume = null;
  rows.each(function () {
    const row = $(this);
    const name = row.find(".market_listing_name, .market_item_name, .market_listing_item_name").first().text().trim();
    if (name !== expectedName) return; // row belongs to a different item
    // Price: the inner price element is authoritative; the fee-annotated
    // wrapper is the fallback (fee text is stripped by parseMoney anyway).
    let priceText = row.find(".market_list_price, .market_listing_price, .normal_price").first().text().trim();
    if (!priceText) {
      priceText = row.find(".market_listing_price_with_fee").first().text().replace(/\([^)]*\)/g, " ").trim();
    }
    const p = parseMoney(priceText);
    if (p == null) return;
    if (price == null || p < price) {
      price = p;
      // 24h sold counter only if the row actually renders one.
      volume = parseVolume(row.find(".market_listing_volume_24h").first().text());
    }
  });
  if (price == null) {
    return { status: "missing" }; // zero listings right now -> N/A, never carried stale
  }
  return { status: "ok", price, volume };
}

async function fetchOne(base, wear, isSt) {
  if (Date.now() > deadline) return { status: "timeout" };
  const expected = isSt ? mhnSt(base, wear) : mhn(base, wear);
  const url = searchUrl(base, wear, isSt);
  requests++;
  try {
    const r = await fetch(url, {
      headers: PAGE_HEADERS,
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
    const html = await r.text();
    const parsed = parseSearchPage(html, expected);
    if (parsed.status === "throttled") {
      rateLimited++;
      sharedDelay = Math.min(MAX_DELAY, Math.max(sharedDelay * 2, MIN_DELAY * 2));
      await sleep(jitter(sharedDelay));
      return parsed;
    }
    if (parsed.status === "ok") {
      // Successful responses slowly relax the pacing again.
      sharedDelay = Math.max(MIN_DELAY, sharedDelay * 0.9);
    }
    return parsed;
  } catch (err) {
    return { status: "error", reason: err && err.message ? err.message : String(err) };
  }
}

/*
 * 2-worker pool (same shape as the main fetcher): the item list is split in
 * half and each worker processes its half sequentially with retry rounds.
 */
async function queryChunk(chunk) {
  const hits = new Map(); // key -> parsed {price, volume}
  const notFound = new Set();
  let retry = new Set(chunk);
  let round = 0;

  let timedOut = false;
  while (retry.size && round < ROUNDS) {
    round++;
    const next = new Set();
    let i = 0;
    for (const item of retry) {
      i++;
      const res = await fetchOne(item.base, item.wear, item.st);
      if (res.status === "ok") {
        hits.set(item.key, { price: res.price, median: null, volume: res.volume });
      } else if (res.status === "missing") {
        notFound.add(item.key);
      } else {
        next.add(item);
      }
      process.stdout.write(
        `\r  round ${round}: ${i}/${retry.size} items (delay ${Math.round(sharedDelay)}ms)`
      );
      if (Date.now() > deadline) {
        console.error("\n  ! time budget exhausted, stopping early");
        // Everything not yet classified is unresolved — without this the
        // summary undercounts a blackout and the abort guard below is blind.
        for (const rest of retry) {
          if (!hits.has(rest.key) && !notFound.has(rest.key)) next.add(rest);
        }
        // `next` now holds exactly the true remainder (this round's failures
        // plus the unprocessed rest); advance retry to it, because the
        // timedOut break below skips the round-end `retry = next` and the
        // returned unresolved would otherwise re-count every item that
        // already priced out earlier in this round.
        retry = next;
        timedOut = true;
        break;
      }
      await sleep(jitter(sharedDelay));
    }
    process.stdout.write("\n");
    if (timedOut) break; // deadline passed: no point cooling off for more rounds

    if (next.size && round < ROUNDS) {
      sharedDelay = Math.min(MAX_DELAY, Math.max(sharedDelay, MIN_DELAY * 2));
      console.log(`\n  ${next.size} item(s) throttled/failed; cooling off ${COOLDOWN_MS / 1000}s before round ${round + 1}`);
      await sleep(COOLDOWN_MS);
    }
    retry = next;
  }
  return { hits, notFound, unresolved: [...retry] };
}

async function fetchPool(items) {
  const chunkSize = Math.ceil(items.length / 2);
  const chunks = [items.slice(0, chunkSize), items.slice(chunkSize)];
  const [a, b] = await Promise.all(chunks.map((c) => queryChunk(c)));
  const hits = new Map([...a.hits, ...b.hits]);
  const notFound = new Set([...a.notFound, ...b.notFound]);
  const unresolved = [...a.unresolved, ...b.unresolved];
  return { hits, notFound, unresolved };
}

/*
 * data/history.json — one snapshot per hourly window, 30 days deep (same
 * thinning as the main fetcher).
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
      "normal = unmarked, st = StatTrak™ (HTML extraction variant)",
    entries: history,
  };
  fs.mkdirSync(path.dirname(HISTORY_OUT), { recursive: true });
  fs.writeFileSync(HISTORY_OUT, JSON.stringify(out, null, 2) + "\n");
  return history.length;
}

/*
 * Stale carry-forward source: the previous data/prices.json (the file at OUT,
 * read before this run overwrites it). No file or a currency mismatch means
 * there is nothing to carry. With OUT_FILE=/tmp (local syntax checks / mock
 * harness) the previous database simply does not exist, so nothing is
 * carried.
 */
function loadPrevPrices() {
  try {
    const j = JSON.parse(fs.readFileSync(OUT, "utf8"));
    if (j && Array.isArray(j.prices)) {
      // The doc contract above: a currency mismatch (or no label at all)
      // means there is nothing to carry — carrying prices recorded in another
      // currency would stamp stale_at on values that were never in this one.
      if (j.currency !== CURRENCY_LABEL) {
        console.warn(
          "  ! previous prices DB is " +
            (j.currency ? j.currency : "unlabelled") +
            " but this run fetches " + CURRENCY_LABEL +
            " — no stale carry-forward"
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

async function main() {
  const started = new Date();
  const prevDB = loadPrevPrices();

  /* One (base, wear) item each for the normal and StatTrak variant. */
  const items = [];
  for (const base of RUN_SKINS) {
    for (const wear of WEARS) {
      items.push({ base, wear, st: false, key: mhn(base, wear) });
      items.push({ base, wear, st: true, key: mhnSt(base, wear) });
    }
  }

  const { hits: lookup, notFound, unresolved } = await fetchPool(items);
  console.log(
    `  queried ${items.length} items -> ${lookup.size} priced, ` +
      `${notFound.size} not on market, ${unresolved.length} unresolved, ` +
      `${requests} HTTP requests, ${rateLimited} rate-limits`
  );
  if (notFound.size) {
    console.log(
      `  ${notFound.size} item(s) returned no matching result row: ` +
        [...notFound].slice(0, 6).join(", ") + (notFound.size > 6 ? ", ..." : "") +
        " — delisted, OR the page shape changed (markup drift / throttle body /" +
        " client-rendered results); a single item reads as market state, a" +
        " widespread one fails the run below"
    );
  }

  // Widespread failures are not fine: they mean we were blocked, and
  // committing that would fill the page with holes.
  if (unresolved.length > items.length * 0.3) {
    throw new Error(
      `Steam left ${unresolved.length}/${items.length} items unresolved ` +
        `(likely blocked) — refusing to write a partial database`
    );
  } else if (unresolved.length) {
    console.log(
      `  ${unresolved.length} item(s) unresolved (${Math.round((unresolved.length / items.length) * 100)}% of items)`
    );
  }

  /*
   * The zero-rows case needs its own guard: "missing" is terminal (no retry
   * round ever re-queries it), so a page that yields no rows — a markup
   * drift, a throttle body the regex misses, or client-rendered results —
   * flows straight into notFound and stays there, while the unresolved guard
   * above sees a clean 0. A *widespread* not-found fraction is the signature
   * of a broken extraction, not 100+ skins delisting between runs, so abort
   * it loudly. A handful of genuine delistings stays fine and renders N/A.
   */
  if (notFound.size > items.length * 0.3) {
    throw new Error(
      `${notFound.size}/${items.length} items returned no matching result row ` +
        `(likely the market-page markup drifted or the results are now client-rendered; ` +
        `a few delistings is market state, this is not) — refusing to write an all-holes database`
    );
  }

  // Items that failed transiently this run (throttle/timeout) are carried
  // forward from the previous database and stamped `stale_at` — the page then
  // shows them with an age-based fade instead of a hole. Items that the
  // search answered "no results" for are market state, not failures, and
  // stay N/A (never carried as stale).
  const prevByBase = new Map();
  if (prevDB) for (const p of prevDB.prices || []) prevByBase.set(p.market_hash_name_base, p);
  const prevFetchedAt = prevDB && prevDB.fetched_at ? prevDB.fetched_at : null;
  const unresolvedKeys = new Set(unresolved.map((u) => u.key));
  const carriedNames = new Set();
  function wearRows(base, toName, st) {
    const prevItem = prevByBase.get(base) || null;
    const prevSrc = prevItem ? (st ? prevItem.st_wears : prevItem.wears) : null;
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
          median_price: e.median, // null in the HTML variant
          volume_24h: e.volume,
        };
      }
      if (unresolvedKeys.has(name) && prevFetchedAt) {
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

  const prices = RUN_SKINS.map((base) => {
    const wears = wearRows(base, mhn, false);
    const st_wears = wearRows(base, mhnSt, true);
    const best = lowestRow(wears);
    const stBest = lowestRow(st_wears);

    return {
      market_hash_name_base: base,
      rarity: rarityOf(base),
      lowest_ask: best ? best.price : null,
      lowest_ask_cents: best ? best.price_cents : null,
      lowest_ask_wear: best ? best.wear : null,
      lowest_ask_median: best ? best.median_price : null, // null in the HTML variant
      volume_24h: best ? best.volume_24h : null,
      lowest_stale_at: best ? best.stale_at || null : null,
      wears,
      st_lowest_ask: stBest ? stBest.price : null,
      st_lowest_ask_cents: stBest ? stBest.price_cents : null,
      st_lowest_ask_wear: stBest ? stBest.wear : null,
      st_lowest_ask_median: stBest ? stBest.median_price : null, // null in the HTML variant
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
      "no prices for: " +
        missing.map((m) => m.market_hash_name_base).join(", ") +
        " — refusing to write a broken database"
    );
  }

  /*
   * StatTrak tolerance: some low-liquidity Genesis skins genuinely have no
   * ST listing at all, and one skin losing its only ST listing between runs
   * is normal market noise. A whole batch going dark is the signature of a
   * broken StatTrak filter, so that fails loudly instead of shipping an
   * empty column.
   */
  const stMissing = prices.filter((p) => p.st_lowest_ask == null);
  if (stMissing.length > prices.length * 0.25) {
    throw new Error(
      "no StatTrak prices for " + stMissing.length + "/" + prices.length +
        " skins (over a quarter) — the StatTrak filter is likely broken; " +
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
    source: "https://steamcommunity.com/market/search/ (Steam Community Market, HTML extraction)",
    currency: CURRENCY_LABEL,
    volume_note:
      "volume_24h = units sold on the Steam market in the last 24 hours (not active listings); " +
      "the HTML search variant only fills this where a 24h sold counter is rendered on the page",
    median_note:
      "median_price / *_median fields are null: the search pages do not expose the " +
      "24h median sale price that the JSON priceoverview endpoint reports",
    st_note:
      "the st_ fields use StatTrak™ skins; the StatTrak search filter (stattrak=1) " +
      "restricts results to StatTrak items",
    stale_note:
      "cells carrying a stale_at value are carried forward from the previous " +
      "database because the live query for that name failed this run; the page " +
      "fades them with the age of that stale_at timestamp",
    prices,
  };

  if (carriedNames.size) {
    console.log(
      `  ${carriedNames.size} item(s) carried forward from ${prevFetchedAt} ` +
        `(live fetch failed): ${[...carriedNames].slice(0, 6).join(", ")}` +
        (carriedNames.size > 6 ? ", ..." : "")
    );
  }

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + "\n");

  const historyCount = writeHistory(started, prices, stPrices);

  const cheap = [...prices].sort((a, b) => a.lowest_ask - b.lowest_ask)[0];
  const dear = [...prices].sort((a, b) => b.lowest_ask - a.lowest_ask)[0];
  console.log(
    `Wrote ${prices.length} skins to ${OUT} (HTML variant)` +
      ` · cheapest: ${cheap.market_hash_name_base} ${CUR}${cheap.lowest_ask.toFixed(2)}` +
      ` · dearest: ${dear.market_hash_name_base} ${CUR}${dear.lowest_ask.toFixed(2)}`
  );
  console.log(
    `Appended ${HISTORY_OUT} (${historyCount} snapshot(s) kept, ${HISTORY_DAYS}d window)`
  );
}

main().catch((err) => {
  console.error("fetch_prices_html failed:", err && err.message ? err.message : err);
  process.exit(1);
});
