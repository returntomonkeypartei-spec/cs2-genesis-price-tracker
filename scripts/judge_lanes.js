#!/usr/bin/env node
/*
 * Race judge. The multi-lane fetch race (.github/workflows/fetch-prices.yml)
 * runs four Steam-only lanes in parallel — two Playwright lanes (ubuntu +
 * windows runner pools) and two bare-HTTP lanes on the same pools — and each
 * lane writes its OWN self-consistent prices + history pair (plus a metrics
 * file) to a lane-local path and uploads them as a per-lane artifact.
 *
 * This judge downloads those four artifacts and picks the single best lane,
 * then copies that winner's pair VERBATIM to data/prices.json +
 * data/history.json (one writer, one pair, so the two files can never
 * desync). The workflow's existing "Commit & push" dance then runs on the
 * files the judge wrote.
 *
 * A lane is VALID when its pair passes every guard the fetcher itself would
 * have applied:
 *   G1  at least one live cell overall (a wear row with a price, no stale_at)
 *   G2  no skin is entirely empty in its own (normal) column
 *   G3  no more than a quarter of the skins are missing their StatTrak column
 *   G4  no cell carries a stale_at older than MAX_STALE_HOURS (the fetcher's
 *       carry-forward expiry is supposed to have N/A'd those already; a lane
 *       that shipped an ancient value is lying about its age and is rejected)
 *
 * Among valid lanes the judge picks the one with the most LIVE cells
 * (pcount_live: wear rows, across wears + st_wears, where price != null and
 * !stale_at). Ties break by: fastest wall-clock (metrics.elapsed_ms), then
 * fewest 429s (metrics.rateLimited), then the fixed lane priority the caller
 * passes the directories in (pw-windows > pw-ubuntu > http-windows >
 * http-ubuntu). A lane with no metrics file still counts by live cells; its
 * tie-breaks rank last.
 *
 * If NO lane is valid the judge exits 0 without writing: the last-good
 * database in the working tree stays in place, the commit step diffs to
 * "unchanged" and skips, and the workflow still dispatches the Pages deploy
 * so the site keeps serving the last-good data. All-lanes-failed is a GREEN
 * no-op, never a red run — that is the whole point of racing.
 *
 * Usage (as the workflow calls it):
 *   node scripts/judge_lanes.js \
 *     --out data/prices.json --history data/history.json \
 *     [--seed data/prices.json] [--max-stale-hours 48] LANE_DIR_1 LANE_DIR_2 ...
 * LANE_DIR_n in argument order is the fixed priority order for tie-breaks.
 * Each LANE_DIR is expected to hold prices.json, history.json, metrics.json;
 * a lane dir that is missing entirely (its artifact download failed) is
 * rejected, not fatal.
 *
 * --seed names the repository's CURRENT data/prices.json, read BEFORE the
 * winner pair overwrites --out. A lane whose fetch step failed still uploads
 * the seed copy the workflow gave it; its prices.json.fetched_at equals the
 * seed's, and such a lane is rejected ("seed unchanged") so a fully throttled
 * race can never commit stale data back to itself and mask its own failure.
 * The workflow passes --seed and --out as the same path on purpose: the seed
 * is read into memory first, then the winner pair is copied over it.
 */
"use strict";

const fs = require("fs");
const path = require("path");

const MAX_STALE_HOURS = Number(process.env.MAX_STALE_HOURS || 48);

function parseArgs(argv) {
  const args = { out: null, history: null, seed: null, maxStaleHours: MAX_STALE_HOURS, lanes: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") args.out = argv[++i];
    else if (a === "--history") args.history = argv[++i];
    else if (a === "--seed") args.seed = argv[++i];
    else if (a === "--max-stale-hours") args.maxStaleHours = Number(argv[++i]);
    else args.lanes.push(a);
  }
  return args;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/* A live cell is a wear row with a real price and no stale_at stamp. The
 * live-cell count across wears + st_wears is the judge's primary score: it
 * rewards the lane that actually refreshed the most of the database. */
function countLive(prices) {
  let live = 0;
  for (const s of prices) {
    for (const w of s.wears || []) if (w && w.price != null && !w.stale_at) live++;
    for (const w of s.st_wears || []) if (w && w.price != null && !w.stale_at) live++;
  }
  return live;
}

/* Oldest stale_at in the pair, as an ISO string (or null). */
function oldestStaleAt(prices) {
  let oldest = null;
  for (const s of prices) {
    for (const w of [...(s.wears || []), ...(s.st_wears || [])]) {
      if (w && w.stale_at) {
        const t = Date.parse(w.stale_at);
        if (Number.isFinite(t) && (oldest === null || t < oldest)) oldest = t;
      }
    }
  }
  return oldest;
}

function validateLane(dir, maxStaleHours, seedFetchedAt) {
  const prices = readJson(path.join(dir, "prices.json"));
  if (!prices || !Array.isArray(prices.prices) || !prices.prices.length) {
    return { ok: false, why: "missing/unreadable prices.json", prices: null, metrics: null };
  }
  const history = readJson(path.join(dir, "history.json"));
  if (!history || !Array.isArray(history.entries)) {
    // The pair must be self-consistent; a lane whose history file is gone
    // cannot be the committed pair (the page reads both).
    return { ok: false, why: "missing/unreadable history.json", prices: null, metrics: null };
  }
  const metrics = readJson(path.join(dir, "metrics.json"));

  // A lane whose fetch step failed still uploads its seed (the last-good DB
  // the workflow copied into lane-out before the fetcher ran). That pair is
  // byte-for-byte the repository's current data: committing it would be a
  // no-op, and letting it "win" on live cells would mask a fully throttled
  // race. A fetcher that succeeded always stamps a fresh fetched_at.
  if (seedFetchedAt && prices.fetched_at === seedFetchedAt) {
    return { ok: false, why: "seed unchanged (lane fetched nothing new)", prices, metrics };
  }

  const total = prices.prices.length;
  const live = countLive(prices.prices);
  if (live === 0) return { ok: false, why: "no live cells (G1)", prices, metrics };

  // G2: every skin has at least one priced row in its own normal column.
  const emptyNormal = prices.prices.filter((s) => s.lowest_ask == null).length;
  if (emptyNormal > 0) {
    return { ok: false, why: `G2: ${emptyNormal} skin(s) empty in their normal column`, prices, metrics };
  }

  // G3: at most a quarter of skins may be missing their StatTrak column.
  const stMissing = prices.prices.filter((s) => s.st_lowest_ask == null).length;
  if (stMissing > total * 0.25) {
    return { ok: false, why: `G3: ${stMissing}/${total} skins missing StatTrak`, prices, metrics };
  }

  // G4: nothing carried may be older than the cap.
  const oldest = oldestStaleAt(prices.prices);
  if (oldest !== null && Date.now() - oldest > maxStaleHours * 3600 * 1000) {
    const ageHrs = Math.round((Date.now() - oldest) / 3600000);
    return { ok: false, why: `G4: oldest carried value ${ageHrs}h (> ${maxStaleHours}h)`, prices, metrics };
  }

  return { ok: true, live, prices, metrics };
}

function elapsedMs(m) {
  return m && Number.isFinite(m.elapsed_ms) ? m.elapsed_ms : Infinity;
}
function rateLimitedCount(m) {
  return m && Number.isFinite(m.rateLimited) ? m.rateLimited : Infinity;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.out || !args.history || !args.lanes.length) {
    console.error("usage: judge_lanes.js --out <prices> --history <history> [--seed <repo prices.json>] [--max-stale-hours 48] [laneDir ...]");
    process.exit(2);
  }

  // The seed is the repository's current data/prices.json (read BEFORE the
  // winner copy overwrites args.out). A lane pair whose fetched_at still
  // matches it uploaded nothing new — its fetch failed and the seed it was
  // handed is what it re-uploaded.
  let seedFetchedAt = null;
  if (args.seed) {
    const seed = readJson(args.seed);
    seedFetchedAt = seed && typeof seed.fetched_at === "string" ? seed.fetched_at : null;
  }

  const candidates = args.lanes.map((dir, i) => {
    const lane = { name: path.basename(dir), dir, priority: i, ...validateLane(dir, args.maxStaleHours, seedFetchedAt) };
    return lane;
  });

  for (const c of candidates) {
    const m = c.metrics;
    console.log(
      `  lane ${c.name.padEnd(14)} ${c.ok ? "VALID" : "REJECTED"} ` +
        (c.ok
          ? `(live ${c.live}, ` +
            (m ? `${m.requests} req / ${m.rateLimited} 429 / ${Math.round(elapsedMs(m) / 1000)}s` : "no metrics") + ")`"
          : `(${c.why})`)
    );
  }

  const valid = candidates.filter((c) => c.ok);
  if (!valid.length) {
    console.error("ALL LANES FAILED — keeping last-good DB");
    // GREEN no-op: exit 0, write nothing, so the commit step diffs to
    // "unchanged", skips the commit, and still dispatches the Pages deploy.
    process.exit(0);
  }

  // Sort: live desc, then elapsed asc, then 429s asc, then fixed priority asc.
  valid.sort((a, b) => {
    if (b.live !== a.live) return b.live - a.live;
    const e = elapsedMs(a.metrics) - elapsedMs(b.metrics);
    if (e !== 0) return e;
    const r = rateLimitedCount(a.metrics) - rateLimitedCount(b.metrics);
    if (r !== 0) return r;
    return a.priority - b.priority;
  });
  const winner = valid[0];

  console.log(
    `\nWinner: ${winner.name} (live ${winner.live}, ` +
      (winner.metrics
        ? `${winner.metrics.requests} requests / ${winner.metrics.rateLimited} 429s / ${Math.round(elapsedMs(winner.metrics) / 1000)}s`
        : "no metrics") +
      `) — copying its pair to ${args.out} + ${args.history}`
  );

  // One writer, one pair: copy the winner's two files verbatim so prices and
  // history stay from the same lane and never desync.
  fs.copyFileSync(path.join(winner.dir, "prices.json"), args.out);
  fs.copyFileSync(path.join(winner.dir, "history.json"), args.history);
  console.log(`Copied ${winner.name} pair -> committed by the workflow's commit step.`);
}

main();
