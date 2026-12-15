#!/usr/bin/env node
/*
 * Playwright In-Page fetcher for the Genesis Terminal price tracker.
 *
 * This lane loads the Steam Market page once in a real Chromium browser,
 * then uses page.evaluate() to issue priceoverview requests from inside
 * the page's own context. This provides the most realistic traffic signature.
 */

"use strict";

const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const SKINS = JSON.parse(fs.readFileSync(path.join(ROOT, "skins.json"), "utf8"));
const OUT = process.env.OUT_FILE || path.join(ROOT, "data", "prices.json");
const HISTORY_OUT = process.env.HISTORY_FILE || path.join(ROOT, "data", "history.json");
const CURRENCY = process.env.STEAM_CURRENCY || "3"; // 1 = USD, 3 = EUR
const CURRENCY_LABEL = CURRENCY === "1" ? "USD" : CURRENCY === "3" ? "EUR" : "steam_currency_" + CURRENCY;
const METRICS_FILE = process.env.METRICS_FILE;

const WEARS = [
  "Factory New",
  "Minimal Wear",
  "Field-Tested",
  "Well-Worn",
  "Battle-Scarred",
];

const STATTRAK_PREFIX = "StatTrak™ ";

// Pacing constants
const MIN_DELAY = Number(process.env.REQUEST_DELAY_MS || 800);
const MAX_DELAY = Number(process.env.MAX_DELAY_MS || 3000);
const ROUNDS = Number(process.env.ROUNDS || 2);
const MAX_REQUESTS = Number(process.env.MAX_REQUESTS || 260);
const MAX_RUNTIME_MS = Number(process.env.MAX_RUNTIME_MS || 20 * 60 * 1000);
const MAX_STALE_HOURS = Number(process.env.MAX_STALE_HOURS || 48);
const BLOCK_RATIO = Number(process.env.BLOCK_UNRESOLVED_RATIO || 0.8);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms) => ms + Math.random() * ms * 0.3;

async function main() {
  const runStart = Date.now();
  const deadline = runStart + MAX_RUNTIME_MS;

  console.log("Launching Playwright Chromium...");
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36"
  });
  const page = await context.newPage();

  console.log("Warming up on Steam Market...");
  await page.goto("https://steamcommunity.com/market/", { waitUntil: "networkidle" });

  let requests = 0;
  let rateLimited = 0;
  let throttleStreak = 0;
  let anySuccess = false;
  let blackout = false;
  let sharedDelay = MIN_DELAY;

  const lookup = new Map();
  const notFound = new Set();

  const names = [];
  for (const base of SKINS) {
    for (const wear of WEARS) {
      names.push(base + " (" + wear + ")");
      names.push(STATTRAK_PREFIX + base + " (" + wear + ")");
    }
  }

  let retry = new Set(names);
  let round = 0;

  while (retry.size && round < ROUNDS && !blackout) {
    round++;
    const next = new Set();
    let i = 0;

    for (const name of retry) {
      if (blackout || requests >= MAX_REQUESTS || Date.now() > deadline) break;

      i++;
      requests++;

      try {
        const res = await page.evaluate(async (url) => {
          const r = await fetch(url);
          if (r.status === 429) return { status: 429 };
          if (!r.ok) return { status: r.status };
          const j = await r.json();
          return { status: 200, data: j };
        }, `https://steamcommunity.com/market/priceoverview/?appid=730&currency=${CURRENCY}&market_hash_name=${encodeURIComponent(name)}`);

        if (res.status === 200) {
          anySuccess = true;
          throttleStreak = 0;
          sharedDelay = Math.max(MIN_DELAY, sharedDelay * 0.9);

          if (res.data && res.data.success) {
            lookup.set(name, res.data);
          } else {
            notFound.add(name);
          }
        } else if (res.status === 429) {
          rateLimited++;
          throttleStreak++;
          sharedDelay = Math.min(MAX_DELAY, Math.max(sharedDelay * 2, MIN_DELAY * 2));
          if (throttleStreak >= (anySuccess ? 60 : 25)) blackout = true;
          await sleep(jitter(sharedDelay));
        } else {
          next.add(name);
        }
      } catch (err) {
        next.add(name);
      }

      process.stdout.write(`\r  round ${round}: ${i}/${retry.size} names (delay ${Math.round(sharedDelay)}ms)`);
      if (Date.now() > deadline) break;
      await sleep(jitter(sharedDelay));
    }

    if (next.size && round < ROUNDS && !blackout) {
      console.log(`\n  ${next.size} name(s) failed; cooling off 10s...`);
      await sleep(10000);
      retry = next;
    } else {
      break;
    }
  }

  console.log(`\n  Sweep finished: ${lookup.size} priced, ${rateLimited} 429s`);

  // Build the DB structure (logic from fetch_prices.js)
  const prevDB = loadPrevPrices();
  const prevByBase = new Map();
  if (prevDB) for (const p of prevDB.prices || []) prevByBase.set(p.market_hash_name_base, p);
  const prevFetchedAt = prevDB && prevDB.fetched_at ? prevDB.fetched_at : null;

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
        const e = lookup.get(name);
        if (e) {
          return {
            wear,
            price: parseMoney(e.lowest_price),
            price_cents: Math.round(parseMoney(e.lowest_price) * 100),
            median_price: parseMoney(e.median_price),
            volume_24h: parseVolume(e.volume)
          };
        }
        if (prevFetchedAt) {
          const p = prevRows.get(wear);
          if (p && p.price != null) {
            const staleAt = p.stale_at || prevFetchedAt;
            if (Date.now() - Date.parse(staleAt) < MAX_STALE_HOURS * 3600 * 1000) {
              return { ...p, stale_at: staleAt };
            }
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
      st_wears
    };
  });

  // Write files
  const finalData = {
    fetched_at: new Date().toISOString(),
    source: "https://steamcommunity.com/market/ (Steam Community Market - Playwright)",
    currency: CURRENCY_LABEL,
    prices
  };
  fs.writeFileSync(OUT, JSON.stringify(finalData, null, 2) + "\n");
  writeHistory(new Date(), prices);

  if (METRICS_FILE) {
    fs.writeFileSync(METRICS_FILE, JSON.stringify({
      requests, rateLimited, elapsed_ms: Date.now() - runStart, priced: lookup.size,
      not_found: notFound.size, unresolved: names.length - lookup.size - notFound.size
    }, null, 2));
  }

  await browser.close();
}

function parseMoney(s) {
  if (s == null) return null;
  const cleaned = String(s).replace(/[^0-9.,]/g, "");
  if (!cleaned) return null;
  const lastDot = cleaned.lastIndexOf(".");
  const lastComma = cleaned.lastIndexOf(",");
  let normalized = cleaned;
  if (lastDot > -1 && lastComma > -1) {
    if (lastComma > lastDot) normalized = cleaned.replace(/\./g, "").replace(",", ".");
    else normalized = cleaned.replace(/,/g, "");
  } else if (lastComma > -1) {
    const group = cleaned.length - lastComma - 1;
    normalized = group === 3 ? cleaned.replace(/,/g, "") : cleaned.replace(/,/g, ".");
  } else if (lastDot > -1) {
    const group = cleaned.length - lastDot - 1;
    normalized = group === 3 ? cleaned.replace(/\./g, "") : cleaned;
  }
  return Number(normalized) || null;
}

function parseVolume(s) {
  if (s == null) return null;
  const t = String(s).replace(/[^0-9]/g, "");
  return t ? Number(t) : null;
}

function loadPrevPrices() {
  try {
    return JSON.parse(fs.readFileSync(OUT, "utf8"));
  } catch (e) { return null; }
}

const RARITY = {
  "M4A4 | Full Throttle": "Covert", "AK-47 | The Oligarch": "Covert", "AWP | Ice Coaled": "Classified",
  "MP7 | Smoking Kills": "Classified", "Glock-18 | Mirror Mosaic": "Classified", "Nova | Ocular": "Restricted",
  "M4A1-S | Liquidation": "Restricted", "Dual Berettas | Angel Eyes": "Restricted", "MAC-10 | Cat Fight": "Restricted",
  "UMP-45 | Continuum": "Restricted", "SCAR-20 | Caged": "Mil-Spec", "AUG | Trigger Discipline": "Mil-Spec",
  "P2000 | Red Wing": "Mil-Spec", "MP9 | Broken Record": "Mil-Spec", "P250 | Bullfrog": "Mil-Spec",
  "MAG-7 | MAGnitude": "Mil-Spec", "MP5-SD | Focus": "Mil-Spec"
};

// --- History logic ---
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

main().catch(err => {
  console.error(err);
  process.exit(1);
});
