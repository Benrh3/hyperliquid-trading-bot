// scripts/refresh-settled-funding.ts
// Incrementally refresh settled_funding for HYPE and BTC, on both venues
// (Hyperliquid + dYdX), through today. Fetches only the gap since the last
// stored hour_ts per venue+coin (or from EPOCH_START if empty).
// Runs a gap audit after insertion and reports coverage.
//
// This MUST run hourly (see scripts/install-settled-funding-refresh-cron.sh)
// — CrossVenueFundingBasis's accrual now reads settled_funding exclusively
// and simply stops advancing if a venue's data here goes stale, so an
// unscheduled refresh silently freezes that bot's P&L, not just this
// report.
//
// Usage:
//   npx tsx scripts/refresh-settled-funding.ts
//   DB_PATH=/path/to/bot.db npx tsx scripts/refresh-settled-funding.ts
//
// dYdX notes:
//   - Ticker format differs from the coin key ("HYPE" → "HYPE-USD").
//   - The historicalFunding endpoint only paginates BACKWARD from now via
//     effectiveBeforeOrAt — there's no "give me everything after X" call —
//     so "incremental" here means: page backward from now, keep only rows
//     newer than the existing max, and stop once we reach it (or run out
//     of pages). On an empty table this walks the full history once.

import Database from "better-sqlite3";
import { resolve } from "path";

const DB_PATH  = process.env["DB_PATH"] ?? resolve(process.cwd(), "data/bot.db");
const HOUR_MS  = 3_600_000;
const HL_URL   = "https://api.hyperliquid.xyz/info";
const DYDX_URL = "https://indexer.dydx.trade/v4/historicalFunding";

// Floor for fetches when a venue+coin table is empty.
// HYPE launched Nov 2024; BTC has HL history from at least Jan 2024.
const EPOCH_START: Record<string, number> = {
  HYPE: new Date("2024-11-01T00:00:00Z").getTime(),
  BTC:  new Date("2024-01-01T00:00:00Z").getTime(),
};
const COINS = ["HYPE", "BTC"] as const;

const DYDX_TICKER: Record<string, string> = { HYPE: "HYPE-USD", BTC: "BTC-USD" };

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

const db = new Database(DB_PATH);

db.exec(`
  CREATE TABLE IF NOT EXISTS settled_funding (
    venue           TEXT    NOT NULL,
    coin            TEXT    NOT NULL,
    hour_ts         INTEGER NOT NULL,
    rate            REAL    NOT NULL,
    source_endpoint TEXT    NOT NULL,
    fetched_at      INTEGER NOT NULL,
    PRIMARY KEY (venue, coin, hour_ts)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_sf_coin_ts ON settled_funding (coin, hour_ts);
`);

const stmtInsert = db.prepare(
  `INSERT OR IGNORE INTO settled_funding (venue, coin, hour_ts, rate, source_endpoint, fetched_at)
   VALUES (?, ?, ?, ?, ?, ?)`
);

const doBatch = db.transaction((
  venue: string,
  coin: string,
  rows: Array<{ hour_ts: number; rate: number }>,
  ep: string,
  fetchedAt: number,
) => {
  let inserted = 0;
  for (const r of rows) {
    inserted += stmtInsert.run(venue, coin, r.hour_ts, r.rate, ep, fetchedAt).changes;
  }
  return inserted;
});

// ── Fetch: HL fundingHistory (paginated forward, oldest-first from startTime) ──

async function fetchHLIncremental(
  coin: string,
  startMs: number,
): Promise<{ rows: Array<{ hour_ts: number; rate: number }>; endpoint: string }> {
  const endpoint = `${HL_URL} [POST type=fundingHistory coin=${coin}]`;
  const rows: Array<{ hour_ts: number; rate: number }> = [];
  let startTime = startMs;
  let page = 0;

  while (true) {
    let resp: Response;
    let retries = 0;

    while (true) {
      resp = await fetch(HL_URL, {
        method:  "POST",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify({ type: "fundingHistory", coin, startTime }),
      });
      if (resp.status === 429) {
        retries++;
        const wait = retries * 10_000;
        process.stderr.write(`  HL ${coin}: 429 rate-limit, waiting ${wait / 1000}s (retry ${retries})\n`);
        await sleep(wait);
        continue;
      }
      if (!resp.ok) throw new Error(`HL HTTP ${resp.status}`);
      break;
    }

    const entries = await resp.json() as Array<{ fundingRate: string; time: number }>;
    for (const e of entries) {
      const rate = parseFloat(e.fundingRate);
      if (!Number.isFinite(rate)) continue;
      rows.push({ hour_ts: Math.floor(e.time / HOUR_MS) * HOUR_MS, rate });
    }

    page++;
    if (entries.length < 500) break;
    startTime = entries[entries.length - 1]!.time + 1;
    await sleep(page % 20 === 0 ? 3_000 : 300);
  }

  process.stderr.write(`  HL ${coin}: ${rows.length} rows fetched (${page} page(s))\n`);
  return { rows, endpoint };
}

// ── Fetch: dYdX historicalFunding (paginated backward from now, stop at overlap) ──

async function fetchDydxIncremental(
  coin: string,
  existingMaxTs: number,
): Promise<{ rows: Array<{ hour_ts: number; rate: number }>; endpoint: string }> {
  const ticker   = DYDX_TICKER[coin]!;
  const base     = `${DYDX_URL}/${encodeURIComponent(ticker)}`;
  const endpoint = base;
  const rows: Array<{ hour_ts: number; rate: number }> = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  let page = 0;

  while (true) {
    const url = cursor
      ? `${base}?limit=200&effectiveBeforeOrAt=${encodeURIComponent(cursor)}`
      : `${base}?limit=200`;
    const resp = await fetch(url, { headers: { Accept: "application/json" } });
    if (!resp.ok) throw new Error(`dYdX HTTP ${resp.status} — ${url}`);
    const data = await resp.json() as {
      historicalFunding?: Array<{ effectiveAt: string; rate: string }>
    };
    const entries = data.historicalFunding ?? [];
    if (entries.length === 0) break;

    let reachedExisting = false;
    for (const e of entries) {
      if (seen.has(e.effectiveAt)) continue;
      seen.add(e.effectiveAt);
      const rate = parseFloat(e.rate);
      if (!Number.isFinite(rate)) continue;
      // Floor to exact hour boundary — dYdX effectiveAt can have sub-second ms offsets
      const hour_ts = Math.floor(new Date(e.effectiveAt).getTime() / HOUR_MS) * HOUR_MS;
      if (hour_ts <= existingMaxTs) { reachedExisting = true; continue; }
      rows.push({ hour_ts, rate });
    }

    page++;
    if (page % 10 === 0) process.stderr.write(`  dYdX ${coin}: page ${page}, ${rows.length} new so far\n`);
    if (entries.length < 200 || reachedExisting) break;
    cursor = entries[entries.length - 1]!.effectiveAt;
    await sleep(150);
  }

  process.stderr.write(`  dYdX ${coin}: ${rows.length} new rows fetched (${page} page(s))\n`);
  return { rows, endpoint };
}

function gapAudit(rows: Array<{ hour_ts: number; rate: number }>): {
  gaps: Array<{ from: number; to: number; hours: number }>;
  missingTotal: number;
} {
  const gaps: Array<{ from: number; to: number; hours: number }> = [];
  let missingTotal = 0;
  for (let i = 1; i < rows.length; i++) {
    const expected = rows[i - 1]!.hour_ts + HOUR_MS;
    if (rows[i]!.hour_ts !== expected) {
      const hours = Math.round((rows[i]!.hour_ts - rows[i - 1]!.hour_ts) / HOUR_MS) - 1;
      gaps.push({ from: rows[i - 1]!.hour_ts, to: rows[i]!.hour_ts, hours });
      missingTotal += hours;
    }
  }
  return { gaps, missingTotal };
}

const NOW_MS   = Date.now();
const NOW_HOUR = Math.floor(NOW_MS / HOUR_MS) * HOUR_MS;

for (const venue of ["hyperliquid", "dydx"] as const) {
  for (const coin of COINS) {
    console.log(`\n${"═".repeat(62)}`);
    console.log(`  Refreshing settled_funding  ${venue} / ${coin}`);
    console.log("═".repeat(62));

    const existing = db.prepare(`
      SELECT MIN(hour_ts) AS mn, MAX(hour_ts) AS mx, COUNT(*) AS n
      FROM settled_funding WHERE venue = ? AND coin = ?
    `).get(venue, coin) as { mn: number | null; mx: number | null; n: number };

    if (existing.n > 0) {
      console.log(`  Existing: ${existing.n.toLocaleString()} rows`);
      console.log(`            ${new Date(existing.mn!).toISOString()} → ${new Date(existing.mx!).toISOString()}`);
    } else {
      console.log(`  Existing: 0 rows`);
    }

    try {
      if (venue === "hyperliquid") {
        const fetchFrom = existing.mx !== null ? existing.mx + HOUR_MS : (EPOCH_START[coin] ?? 0);
        const hoursGap  = Math.round((NOW_HOUR - fetchFrom) / HOUR_MS);
        if (hoursGap <= 0) {
          console.log(`  Already current (last row is ${new Date(existing.mx!).toISOString()}). Nothing to fetch.`);
        } else {
          console.log(`  Fetching from ${new Date(fetchFrom).toISOString()} (+${hoursGap.toLocaleString()} h gap)…`);
          const fetchedAt = Date.now();
          const { rows, endpoint } = await fetchHLIncremental(coin, fetchFrom);
          const inserted = doBatch(venue, coin, rows, endpoint, fetchedAt);
          console.log(`  Fetched ${rows.length.toLocaleString()} rows, inserted ${inserted.toLocaleString()} new`);
        }
      } else {
        const existingMaxTs = existing.mx ?? (EPOCH_START[coin] ?? 0) - HOUR_MS;
        console.log(`  Paging backward from now, stopping at/above ${new Date(existingMaxTs).toISOString()}…`);
        const fetchedAt = Date.now();
        const { rows, endpoint } = await fetchDydxIncremental(coin, existingMaxTs);
        const inserted = doBatch(venue, coin, rows, endpoint, fetchedAt);
        console.log(`  Fetched ${rows.length.toLocaleString()} new rows, inserted ${inserted.toLocaleString()}`);
      }
    } catch (e) {
      console.error(`  FAILED: ${(e as Error).message}`);
      continue;
    }

    // ── Gap audit ──────────────────────────────────────────────────────────
    const allRows = db.prepare(`
      SELECT hour_ts, rate FROM settled_funding
      WHERE venue = ? AND coin = ?
      ORDER BY hour_ts ASC
    `).all(venue, coin) as Array<{ hour_ts: number; rate: number }>;

    if (allRows.length === 0) {
      console.log(`  No data after refresh — ${venue} may not have ${coin} funding history yet.`);
      continue;
    }

    console.log(`\n  Post-refresh: ${allRows.length.toLocaleString()} rows`);
    console.log(`  Range:        ${new Date(allRows[0]!.hour_ts).toISOString()} → ${new Date(allRows[allRows.length - 1]!.hour_ts).toISOString()}`);

    const { gaps, missingTotal } = gapAudit(allRows);
    if (gaps.length === 0) {
      console.log(`  Gaps:         none — series is contiguous`);
    } else {
      console.log(`  Gaps:         ${gaps.length} gap(s), ${missingTotal.toLocaleString()} missing hour(s):`);
      for (const g of gaps.slice(0, 10)) {
        console.log(`    ${new Date(g.from).toISOString().slice(0, 16)} → ${new Date(g.to).toISOString().slice(0, 16)}  (${g.hours}h)`);
      }
      if (gaps.length > 10) console.log(`    … and ${gaps.length - 10} more gap(s)`);
    }

    const tailGapHours = Math.round((NOW_HOUR - allRows[allRows.length - 1]!.hour_ts) / HOUR_MS);
    if (tailGapHours > 4) {
      console.log(`  WARNING: last row is ${tailGapHours}h before now — ${venue} may lag, or this script hasn't run in a while`);
    } else {
      console.log(`  Tail gap:     ${tailGapHours}h (typical settlement lag is 1-2h)`);
    }
  }
}

console.log(`\n${"═".repeat(62)}`);
console.log("Done.");
db.close();
