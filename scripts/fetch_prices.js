#!/usr/bin/env node
/*
 * Fetches current prices for the CS2 Genesis Terminal skins and writes them
 * to data/prices.json.
 *
 * Data source: CSFloat public market API (tracks Steam market listings; no
 * API key required). Prices are USD.
 *
 * Usage: node scripts/fetch_prices.js
 * Env:   PRICE_LIST_URL  - override the price-list endpoint
 *        OUT_FILE        - override the output path
 *
 * Exits non-zero if the source is unreachable so the workflow step fails
 * and no stale/broken commit is pushed.
 */
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const SKINS = JSON.parse(fs.readFileSync(path.join(ROOT, "skins.json"), "utf8"));
const OUT = process.env.OUT_FILE || path.join(ROOT, "data", "prices.json");
const API = process.env.PRICE_LIST_URL || "https://api.csfloat.com/market/items";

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

function num(v) {
  // Accept either USD dollars or integer minor units, depending on source.
  if (v == null) return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return n;
}

async function main() {
  const res = await fetch(API, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw new Error("price source returned HTTP " + res.status);
  }
  const body = await res.json();
  const arr = Array.isArray(body) ? body : body.items || body.data || [];

  // Build a lookup: market_hash_name -> { price, count }
  const lookup = new Map();
  for (const it of arr) {
    const name = it.market_hash_name;
    if (!name) continue;
    let price = num(it.price);
    if (price == null && it.price_micro != null) {
      price = num(it.price_micro / 1e6);
    }
    if (price == null) continue;
    const count = it.item_count ?? it.listings ?? it.quantity ?? null;
    // Keep the lowest ask seen for this exact mhn.
    const prev = lookup.get(name);
    if (prev && prev.price != null && price < prev.price) {
      prev.price = price;
      if (count != null) prev.count = count;
    } else {
      lookup.set(name, { price, count });
    }
  }

  const prices = SKINS.map((base) => {
    const wears = WEARS.map((wear) => {
      const e = lookup.get(mhn(base, wear));
      const price = e ? e.price : null;
      return {
        wear,
        price,
        price_cents: price == null ? null : Math.round(price * 100),
        count: e ? e.count : null,
      };
    });
    // Lowest ask across any wear (only among wears that actually have a price).
    const priced = wears.filter((w) => w.price != null);
    const best = priced.sort((a, b) => a.price - b.price)[0] || null;

    return {
      market_hash_name_base: base,
      rarity: rarityOf(base),
      lowest_ask: best ? best.price : null,
      lowest_ask_cents: best ? best.price_cents : null,
      lowest_ask_wear: best ? best.wear : null,
      for_sale_count: best ? best.count : null,
      wears,
    };
  });

  const out = {
    fetched_at: new Date().toISOString(),
    source: API,
    currency: "USD",
    prices,
  };

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + "\n");

  const missing = prices.filter((p) => p.lowest_ask == null).length;
  console.log(
    `Wrote ${prices.length} skins to ${OUT} ` +
      `(${prices.length - missing} with prices, ${missing} missing).`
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
