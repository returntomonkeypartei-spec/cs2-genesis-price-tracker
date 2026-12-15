#!/usr/bin/env node
/*
 * Batched Steam fetcher for the Genesis Terminal price tracker.
 *
 * Uses the Steam Market Search API to fetch multiple items at once.
 * Endpoint: /market/search/render/
 *
 * This is much more efficient than the per-item fetcher as it can return
 * up to 100 items per request. For the 170 items in the Genesis collection,
 * it only needs 2-3 requests.
 */

"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const SKINS = JSON.parse(fs.readFileSync(path.join(ROOT, "skins.json"), "utf8"));
const OUT = process.env.OUT_FILE || path.join(ROOT, "data", "prices.json");
const HISTORY_OUT = process.env.HISTORY_FILE || path.join(ROOT, "data", "history.json");
const CURRENCY = process.env.STEAM_CURRENCY || "3"; // 1 = USD, 3 = EUR
const CURRENCY_LABEL = CURRENCY === "1" ? "USD" : CURRENCY === "3" ? "EUR" : "steam_currency_" + CURRENCY;
const METRICS_FILE = process.env.METRICS_FILE;

const SEARCH_URL = "https://steamcommunity.com/market/search/render/";
const GENESIS_TAG = "tag_set_community_36";

const WEARS = [
  "Factory New",
  "Minimal Wear",
  "Field-Tested",
  "Well-Worn",
  "Battle-Scarred",
];

const STATTRAK_PREFIX = "StatTrak™ ";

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

// --- Helpers copied from fetch_prices.js for consistency ---

function parseMoney(s) {
  if (s == null) return null;
  const cleaned = String(s).replace(/[^0-9.,]/g, "");
  if (!cleaned) return null;
  const lastDot = cleaned.lastIndexOf(".");
  const lastComma = cleaned.lastIndexOf(",");
  let normalized = cleaned;
  if (lastDot > -1 && lastComma > -1) {
    if (lastComma > lastDot) {
      normalized = cleaned.replace(/\./g, "").replace(",", ".");
    } else {
      normalized = cleaned.replace(/,/g, "");
    }
  } else if (lastComma > -1) {
    const group = cleaned.length - lastComma - 1;
    normalized = group === 3 ? cleaned.replace(/,/g, "") : cleaned.replace(/,/g, ".");
  } else if (lastDot > -1) {
    const group = cleaned.length - lastDot - 1;
    normalized = group === 3 ? cleaned.replace(/\./g, "") : cleaned;
  }
  const n = Number(normalized);
  return Number.isFinite(n) ? n : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms) => ms + Math.random() * ms * 0.3;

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

// --- History logic from fetch_prices.js ---
const HISTORY_DAYS = 30;
const HISTORY_MAX_POINTS = HISTORY_DAYS * 24;
const HISTORY_WINDOW_MS = 60 * 60 * 1000;

function round2(n) { return n == null ? null : Math.round(n * 100) / 100; }

function loadHistory() {
  try {
    const j = JSON.parse(fs.readFileSync(HISTORY_OUT, "utf8"));
    return Array.isArray(j.entries) ? j.entries : [];
  } catch (e) { return []; }
}

function writeHistory(now, prices) {
  let history = loadHistory();
  const snapshot = {
    ts: now.toISOString(),
    normal: {},
    st: {}
  };
  for (const p of prices) {
    snapshot.normal[p.market_hash_name_base] = round2(p.lowest_ask);
    snapshot.st[p.market_hash_name_base] = round2(p.st_lowest_ask);
  }

  history.push(snapshot);
  history.sort((a, b) => new Date(a.ts) - new Date(b.ts));
  const cutoff = new Date(now.getTime() - HISTORY_DAYS * 24 * 60 * 60 * 1000).toISOString();
  history = history.filter(e => e.ts >= cutoff);

  const thinned = [];
  for (const e of history) {
    const last = thinned[thinned.length - 1];
    if (last && new Date(e.ts) - new Date(last.ts) < HISTORY_WINDOW_MS) thinned[thinned.length - 1] = e;
    else thinned.push(e);
  }

  const out = {
    updated_at: now.toISOString(),
    days: HISTORY_DAYS,
    window_hours: 1,
    entries: thinned.slice(-HISTORY_MAX_POINTS)
  };
  fs.writeFileSync(HISTORY_OUT, JSON.stringify(out, null, 2) + "\n");
}

// --- Main ---

async function fetchAllBatched() {
  const runStart = Date.now();
  let requests = 0;
  let rateLimited = 0;
  const lookup = new Map();

  let start = 0;
  const count = 100;
  let totalCount = 1;
  let consecutive429 = 0;
  const MAX_CONSECUTIVE_429 = 10;

  while (start < totalCount) {
    if (requests >= 50 || consecutive429 >= MAX_CONSECUTIVE_429) break;
    const url = `${SEARCH_URL}?query=&start=${start}&count=${count}&search_descriptions=0&sort_column=name&sort_dir=asc&appid=730&category_730_ItemSet[]=${GENESIS_TAG}&norender=1&currency=${CURRENCY}`;
    requests++;
    try {
      const response = await fetch(url, { headers: BROWSER_HEADERS });
      if (response.status === 429) {
        rateLimited++;
        consecutive429++;
        await sleep(jitter(10000));
        continue; // Simple retry
      }
      consecutive429 = 0;
      const data = await response.json();
      if (data && data.success && data.results) {
        totalCount = data.total_count;
        for (const item of data.results) {
          lookup.set(item.hash_name, {
            price: parseMoney(item.sell_price_text),
            listings: item.sell_listings
          });
        }
      }
    } catch (err) { break; }
    start += count;
    await sleep(jitter(1000));
  }

  const prevDB = (() => {
    try { return JSON.parse(fs.readFileSync(OUT, "utf8")); } catch (e) { return null; }
  })();
  const prevByBase = new Map();
  if (prevDB) for (const p of prevDB.prices || []) prevByBase.set(p.market_hash_name_base, p);
  const prevFetchedAt = prevDB ? prevDB.fetched_at : null;

  const prices = SKINS.map(base => {
    const buildWears = (isSt) => {
      const prevItem = prevByBase.get(base);
      const prevRows = new Map();
      if (prevItem) {
        const src = isSt ? prevItem.st_wears : prevItem.wears;
        for (const w of src || []) prevRows.set(w.wear, w);
      }

      return WEARS.map(wear => {
        const name = (isSt ? STATTRAK_PREFIX : "") + base + " (" + wear + ")";
        const found = lookup.get(name);
        if (found) {
          return { wear, price: found.price, price_cents: found.price ? Math.round(found.price * 100) : null, median_price: null, volume_24h: null };
        }
        if (prevFetchedAt) {
          const p = prevRows.get(wear);
          if (p && p.price != null) {
            const staleAt = p.stale_at || prevFetchedAt;
            if (Date.now() - Date.parse(staleAt) < 48 * 3600 * 1000) return { ...p, stale_at: staleAt };
          }
        }
        return { wear, price: null, price_cents: null, median_price: null, volume_24h: null };
      });
    };

    const wears = buildWears(false);
    const st_wears = buildWears(true);
    const best = wears.filter(w => w.price != null).sort((a,b) => a.price - b.price)[0] || null;
    const stBest = st_wears.filter(w => w.price != null).sort((a,b) => a.price - b.price)[0] || null;

    return {
      market_hash_name_base: base,
      rarity: RARITY[base],
      lowest_ask: best ? best.price : null,
      lowest_ask_cents: best ? best.price_cents : null,
      lowest_ask_wear: best ? best.wear : null,
      lowest_ask_median: null, volume_24h: null,
      lowest_stale_at: best ? (best.stale_at || null) : null,
      wears,
      st_lowest_ask: stBest ? stBest.price : null,
      st_lowest_ask_cents: stBest ? stBest.price_cents : null,
      st_lowest_ask_wear: stBest ? stBest.wear : null,
      st_lowest_ask_median: null, st_volume_24h: null,
      st_lowest_stale_at: stBest ? (stBest.stale_at || null) : null,
      st_wears
    };
  });

  const finalData = {
    fetched_at: new Date().toISOString(),
    source: "https://steamcommunity.com/market/ (Steam Community Market - Batched)",
    currency: CURRENCY_LABEL,
    prices
  };

  fs.writeFileSync(OUT, JSON.stringify(finalData, null, 2) + "\n");
  writeHistory(new Date(), prices);
  if (METRICS_FILE) {
    fs.writeFileSync(METRICS_FILE, JSON.stringify({
      requests, rateLimited, elapsed_ms: Date.now() - runStart, priced: lookup.size,
      not_found: 0, unresolved: (SKINS.length * 10) - lookup.size
    }, null, 2));
  }
}

fetchAllBatched().catch(err => { console.error(err); process.exit(1); });
