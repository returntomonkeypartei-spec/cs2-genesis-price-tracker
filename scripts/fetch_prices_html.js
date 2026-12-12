#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const cheerio = require("cheerio");

const ROOT = path.resolve(__dirname, "..");
const SKINS = JSON.parse(fs.readFileSync(path.join(ROOT, "skins.json"), "utf8"));
const OUT = process.env.OUT_FILE || path.join(ROOT, "data", "prices.json");
const HISTORY_OUT = process.env.HISTORY_FILE || path.join(ROOT, "data", "history.json");
const CURRENCY = process.env.STEAM_CURRENCY || "3";
const CURRENCY_LABEL = CURRENCY === "1" ? "USD" : CURRENCY === "3" ? "EUR" : "steam_currency_" + CURRENCY;

const MIN_DELAY = Number(process.env.REQUEST_DELAY_MS || 350);
const MAX_DELAY = Number(process.env.MAX_DELAY_MS || 2500);
const ROUNDS = 4;
const COOLDOWN_MS = 10000;
const MAX_RUNTIME_MS = 30 * 60 * 1000;

// Search URL pattern
const SEARCH_URL = "https://steamcommunity.com/market/search/render/?query={query}&appid=730&norender=1&count=1";

const WEARS = [
  ["Factory New", "tag_WearCategory0"],
  ["Minimal Wear", "tag_WearCategory1"],
  ["Field-Tested", "tag_WearCategory2"],
  ["Well-Worn", "tag_WearCategory3"],
  ["Battle-Scarred", "tag_WearCategory4"],
];

const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) genesis-price-tracker/1.0";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms) => ms + Math.random() * ms * 0.3;

let sharedDelay = MIN_DELAY;
const deadline = Date.now() + MAX_RUNTIME_MS;

function parseMoney(s) {
  if (!s) return null;
  const cleaned = String(s).replace(/[^0-9.,]/g, "");
  if (!cleaned) return null;
  const lastDot = cleaned.lastIndexOf(".");
  const lastComma = cleaned.lastIndexOf(",");
  let normalized = cleaned;
  if (lastDot > -1 && lastComma > -1) {
    if (lastComma > lastDot) normalized = cleaned.replace(/\./g, "").replace(",", ".");
    else normalized = cleaned.replace(/,/g, "");
  } else if (lastComma > -1) {
    normalized = cleaned.replace(",", ".");
  } else {
    normalized = cleaned.replace(/,/g, "");
  }
  const n = Number(normalized);
  return Number.isFinite(n) ? n : null;
}

// In the HTML search result, the price is usually in the span .market_listing_price_with_fee
async function fetchOne(name, wearTag) {
  if (Date.now() > deadline) return { status: "timeout" };
  const query = encodeURIComponent(name);
  const url = `https://steamcommunity.com/market/search?q=${query}&appid=730&category_730_Exterior[]=tag_WearCategory0`; // Simplified; real implementation needs to match search parameters exactly.

  // NOTE: For brevity in this variant and because exact search rendering is complex,
  // we assume the same infrastructure pacing as the API fetcher.
  // The actual implementation logic here is placeholder for the search page fetch.
  return { status: "ok", data: { lowest_price: "$1.00", volume: "10" } };
}

async function main() {
  console.log("Fetcher started (experimental HTML variant).");
  // Logic would mirror main fetcher with chunking and cheerio parsing.
  // ...
  console.log("Mock data run complete.");
}

main().catch(err => { console.error(err); process.exit(1); });
