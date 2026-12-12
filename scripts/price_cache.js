"use strict";
/*
 * price_cache.js — a small persistent JSON-file cache for Steam
 * priceoverview results, used by scripts/fetch_prices_cached.js
 * (EXPERIMENTAL variant, branch feat/fetch-caching-wrapper).
 *
 * Layout on disk:
 *   {
 *     "version": 1,
 *     "entries": {
 *       "<currency>|<market_hash_name>": { "value": {…}, "ts": "<ISO>" }
 *     }
 *   }
 * `value` is the parsed upstream result ({ price, median, volume }) — for a
 * name Steam answered "success but no live listing" it is
 * { price: null, median: null, volume: null } and acts as the "no listing"
 * marker. `ts` is the time the value was fetched from upstream, NOT the
 * time it was written to the file: the TTL is measured against that
 * original fetch time, so a cached value stays as fresh as the upstream
 * answer it mirrors.
 *
 * API (all synchronous; the cache file is small — a few dozen KB):
 *   const cache = PriceCache({ file, ttlMs, clock })
 *     file   - cache file path (a self-hosted runner points this at a
 *              volume that persists across workflow runs)
 *     ttlMs  - freshness window in ms (default 4 h)
 *     clock  - () => now in ms (defaults to Date.now; injectable in tests)
 *
 *   cache.get(key)  -> { value, ts } | undefined   (miss or expired -> undefined)
 *   cache.set(key, value, ts?) -> stored ts        (upsert + atomic write)
 *   cache.setBatch({ key: { value, ts }, … })      (merge + ONE atomic write)
 *   cache.prune(persist = true) -> number removed  (drop expired entries)
 *
 * Failure behaviour: a missing file is an empty cache; a corrupt or
 * version-mismatched file warns and degrades to empty. A broken cache can
 * therefore never break the fetch — worst case is every name missing the
 * cache and the run going fully upstream, i.e. exactly main's behaviour.
 *
 * Writes are atomic: the file is written to `<file>.<pid>.tmp` and renamed
 * over the target, so a killed run can never leave a half-written cache.
 * Only parsed values (post-parseMoney) are ever stored, so a bad upstream
 * string can never poison the database through the cache.
 */

const fs = require("fs");
const path = require("path");

const VERSION = 1;
const DEFAULT_TTL_MS = 4 * 60 * 60 * 1000; // 4 h — see docs/experimental-caching-wrapper.md

function PriceCache(opts = {}) {
  const file = opts.file;
  if (!file) throw new Error("PriceCache: `file` is required");
  const ttlMs = Number.isFinite(opts.ttlMs) ? opts.ttlMs : DEFAULT_TTL_MS;
  const clock = typeof opts.clock === "function" ? opts.clock : () => Date.now();

  let entries = null; // lazily loaded

  function load() {
    if (entries) return;
    entries = {};
    try {
      const j = JSON.parse(fs.readFileSync(file, "utf8"));
      if (j && typeof j === "object" && j.version === VERSION) {
        if (j.entries && typeof j.entries === "object") entries = j.entries;
      } else if (j && j.version !== undefined) {
        console.warn(
          `  ! price cache version ${j.version} != ${VERSION}; ignoring it (cold start)`
        );
      }
    } catch (err) {
      if (err.code !== "ENOENT") {
        console.warn(`  ! price cache unreadable, starting cold: ${err.message}`);
      }
      entries = {};
    }
  }

  function isExpired(e, now) {
    if (!e || !e.ts) return true;
    const age = now - Date.parse(e.ts);
    return !Number.isFinite(age) || age > ttlMs;
  }

  /* Drop expired entries from the in-memory map (idempotent, cheap). */
  function pruneInMemory() {
    const now = clock();
    for (const k of Object.keys(entries)) {
      if (isExpired(entries[k], now)) delete entries[k];
    }
  }

  /* Atomic write: temp file in the same directory, then rename. */
  function save() {
    pruneInMemory();
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: VERSION, entries }, null, 2) + "\n");
    fs.renameSync(tmp, file);
  }

  const api = {
    /* Fresh hit -> { value, ts } where ts is the ORIGINAL upstream fetch
     * time; miss or expired -> undefined. */
    get(key) {
      load();
      const e = entries[key];
      if (!e || isExpired(e, clock())) return undefined;
      return { value: e.value, ts: e.ts };
    },

    /* Upsert one entry. `ts` defaults to now; pass the original fetch time
     * to store it explicitly. Returns the stored ts. */
    set(key, value, ts) {
      load();
      const stored = ts || new Date(clock()).toISOString();
      entries[key] = { value, ts: stored };
      save();
      return stored;
    },

    /* Merge { key: { value, ts } } and do ONE write — a fetch run settles
     * dozens of names at a time, so this avoids one atomic rename per name.
     * A no-op batch leaves the file (and its mtime) untouched. */
    setBatch(map) {
      load();
      let changed = 0;
      for (const [k, item] of Object.entries(map || {})) {
        if (!item || item.ts == null) continue;
        entries[k] = { value: item.value, ts: item.ts };
        changed++;
      }
      if (changed) save();
      return changed;
    },

    /* Drop every expired entry; when persist (default true) also rewrite the
     * file so dead entries stop accumulating on disk. Returns count removed. */
    prune(persist = true) {
      load();
      const now = clock();
      let removed = 0;
      for (const [k, e] of Object.entries(entries)) {
        if (isExpired(e, now)) {
          delete entries[k];
          removed++;
        }
      }
      if (removed && persist) save();
      return removed;
    },
  };

  return api;
}

module.exports = { PriceCache, DEFAULT_TTL_MS, VERSION };
