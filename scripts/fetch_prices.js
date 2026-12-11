#!/usr/bin/env node
/*
 * Fetches current prices for the CS2 Genesis Terminal skins from the
 * official Steam Community Market and writes them to data/prices.json.
 *
 * Data source: https://steamcommunity.com/market/priceoverview/
 *   - public endpoint, no API key
 *   - one request per (skin, wear) -> 17 skins x 5 wears = 85 requests
 *   - prices in USD (currency=1); Steam reports the lowest asking price,
 *     the 24h median sale price and the 24h sales volume (units sold,
 *     NOT the number of active listings).
 *
 * Usage: node scripts/fetch_prices.js
 * Env:   OUT_FILE          - override the output path
 *        STEAM_CURRENCY    - Steam currency id (1 = USD, 3 = EUR, ...)
 *        REQUEST_DELAY_MS  - starting pause between requests (default 400)
 *        MAX_DELAY_MS      - cap for the adaptive backoff (default 4000)
 *
 * Exits non-zero when Steam leaves too many names unresolved or a skin ends
 * up with no prices at all, so the workflow fails and no broken database is
 * committed.
 */
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const SKINS = JSON.parse(fs.readFileSync(path.join(ROOT, "skins.json"), "utf8"));
const OUT = process.env.OUT_FILE || path.join(ROOT, "data", "prices.json");
const CURRENCY = process.env.STEAM_CURRENCY || "1"; // 1 = USD
const BASE_URL = "https://steamcommunity.com/market/priceoverview/";

const MIN_DELAY = Number(process.env.REQUEST_DELAY_MS || 400); // ms between requests
const MAX_DELAY = Number(process.env.MAX_DELAY_MS || 4000);    // pacing cap
const ROUNDS = 4;        // how many passes over unresolved names
const MAX_RUNTIME_MS = 8 * 60 * 1000; // hard stop, keeps the workflow tidy
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) genesis-price-tracker/1.0";

const WEARS = [
  "Factory New",
  "Minimal Wear",
  "Field-Tested",
  "Well-Worn",
  "Battle-Scarred",
];

function mhn(base, wear) {
  return base + " (" + wear + ")";
}

/* Steam returns prices as strings such as "$1,234.56" or "1,23 €". */
function parseMoney(s) {
  if (s == null) return null;
  const cleaned = String(s).replace(/[^0-9.,]/g, "");
  if (!cleaned) return null;
  // A trailing comma + two digits with no dot means a European decimal comma.
  const euroStyle = !cleaned.includes(".") && /,\d{2}$/.test(cleaned);
  const normalized = euroStyle ? cleaned.replace(",", ".") : cleaned.replace(/,/g, "");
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
let delay = MIN_DELAY;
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
      headers: {
        Accept: "application/json",
        "User-Agent": USER_AGENT,
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (r.status === 429) {
      rateLimited++;
      delay = Math.min(MAX_DELAY, Math.max(delay * 2, MIN_DELAY * 2));
      await sleep(jitter(delay * 3));
      return { status: "throttled" };
    }
    if (!r.ok) return { status: "http", reason: "HTTP " + r.status };
    const j = await r.json();
    if (!j || !j.success) return { status: "missing" }; // not on the market
    // Successful responses slowly relax the pacing again.
    delay = Math.max(MIN_DELAY, delay * 0.9);
    return { status: "ok", data: j };
  } catch (err) {
    return { status: "error", reason: err && err.message ? err.message : String(err) };
  }
}

async function queryAll(names) {
  const hits = new Map(); // name -> parsed {price, median, volume}
  const notFound = new Set();
  let retry = new Set(names);
  let round = 0;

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
        `\r  round ${round}: ${i}/${retry.size} names (delay ${Math.round(delay)}ms)`
      );
      if (Date.now() > deadline) {
        console.error("\n  ! time budget exhausted, stopping early");
        break;
      }
      await sleep(jitter(delay));
    }

    if (next.size && round < ROUNDS) {
      delay = Math.min(MAX_DELAY, Math.max(delay, MIN_DELAY * 2));
      console.log(`\n  ${next.size} name(s) throttled/failed; cooling off 20s before round ${round + 1}`);
      await sleep(20_000);
    }
    retry = next;
  }
  process.stdout.write("\n");
  return { hits, notFound, unresolved: [...retry] };
}

async function main() {
  const names = [];
  for (const base of SKINS) for (const wear of WEARS) names.push(mhn(base, wear));

  const { hits: lookup, notFound, unresolved } = await queryAll(names);
  console.log(
    `  queried ${names.length} names -> ${lookup.size} priced, ` +
      `${notFound.size} not on market, ${unresolved.length} unresolved, ` +
      `${requests} HTTP requests, ${rateLimited} rate-limits`
  );

  // Steam sometimes simply has no listings for a wear of a rare skin; that's
  // fine and renders as N/A. Widespread failures are not fine: they mean we
  // were blocked, and committing that would fill the page with holes.
  if (unresolved.length > names.length * 0.1) {
    throw new Error(
      `Steam left ${unresolved.length}/${names.length} names unresolved ` +
        `(likely blocked) — refusing to write a partial database`
    );
  }

  const prices = SKINS.map((base) => {
    const wears = WEARS.map((wear) => {
      const e = lookup.get(mhn(base, wear));
      const price = e ? e.price : null;
      return {
        wear,
        price,
        price_cents: price == null ? null : Math.round(price * 100),
        median_price: e ? e.median : null,
        volume_24h: e ? e.volume : null,
      };
    });
    // Lowest ask across any wear (only among wears that actually have a price).
    const priced = wears.filter((w) => w.price != null);
    const best = [...priced].sort((a, b) => a.price - b.price)[0] || null;

    return {
      market_hash_name_base: base,
      rarity: rarityOf(base),
      lowest_ask: best ? best.price : null,
      lowest_ask_cents: best ? best.price_cents : null,
      lowest_ask_wear: best ? best.wear : null,
      lowest_ask_median: best ? best.median_price : null,
      volume_24h: best ? best.volume_24h : null,
      wears,
    };
  });

  const missing = prices.filter((p) => p.lowest_ask == null);
  if (missing.length) {
    throw new Error(
      "no Steam prices for: " +
        missing.map((m) => m.market_hash_name_base).join(", ") +
        " — refusing to write a broken database"
    );
  }

  const out = {
    fetched_at: new Date().toISOString(),
    source: "https://steamcommunity.com/market/ (Steam Community Market)",
    currency: CURRENCY === "1" ? "USD" : "steam_currency_" + CURRENCY,
    volume_note:
      "volume_24h = units sold on the Steam market in the last 24 hours (not active listings)",
    prices,
  };

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + "\n");

  const cheap = [...prices].sort((a, b) => a.lowest_ask - b.lowest_ask)[0];
  const dear = [...prices].sort((a, b) => b.lowest_ask - a.lowest_ask)[0];
  console.log(
    `Wrote ${prices.length} skins (${prices.length} with prices) to ${OUT}` +
      ` · cheapest: ${cheap.market_hash_name_base} $${cheap.lowest_ask.toFixed(2)}` +
      ` · dearest: ${dear.market_hash_name_base} $${dear.lowest_ask.toFixed(2)}`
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
