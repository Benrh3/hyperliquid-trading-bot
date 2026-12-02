// scripts/backfill-candles.ts
// Backfills migration 018's `candles` table from Hyperliquid's
// candleSnapshot API. Idempotent (upsert by primary key) — safe to re-run.
// Runs on the server.
//
// Markets backfilled (see src/candle-loader.ts for why BTC's spot leg is
// UBTC — Hyperliquid has no native BTC spot market):
//   4h — HYPE perp, HYPE spot (@107), BTC perp, UBTC spot (@142). Full
//        history reach for all four — this is the analysis dataset
//        perp-spot-carry.ts reads for basis P&L.
//   1h — same four markets, as far back as candleSnapshot's row cap
//        allows (~208 days as of 2026-12). Chart zoom + precision check;
//        perp-spot-carry.ts uses this to validate the 4h basis estimate.
//   1d — HYPE perp and BTC perp only, for long-range chart display.
//
// Every spot candle is sanity-checked against that symbol's own perp close
// at the same open_time (see src/candle-loader.ts findSanityExclusions) —
// a bar whose basis exceeds SPOT_SANITY_MAX_BPS is a stale/placeholder
// tick, not a real trade, and is excluded before it's ever written. This
// is what caught UBTC's first 11 days after its 2025-02-03 listing. Every
// exclusion is printed below (count, reason, sample values) — never
// dropped silently.
//
// Usage:
//   npx tsx scripts/backfill-candles.ts
//   DB_PATH=/path/to/bot.db npx tsx scripts/backfill-candles.ts

import Database from "better-sqlite3";
import { resolve } from "path";
import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import {
  fetchCandles, resolveCoinId, findSanityExclusions, SPOT_SANITY_MAX_BPS,
  type Market, type FetchedCandle,
} from "../src/candle-loader.js";

const DB_PATH = process.env["DB_PATH"] ?? resolve(process.cwd(), "data/bot.db");

interface Job { symbol: string; market: Market; interval: string; }

// BTC perp funding history on this server goes back to 2023-05-12 — used
// only as a depth check below, never as a startTime bound (startTime:0
// below means "reach as far back as the API will actually serve").
const BTC_FUNDING_START = new Date("2023-05-12T00:00:00Z").getTime();

const JOBS: Job[] = [
  { symbol: "HYPE", market: "perp", interval: "4h" },
  { symbol: "HYPE", market: "spot", interval: "4h" },
  { symbol: "BTC",  market: "perp", interval: "4h" },
  { symbol: "BTC",  market: "spot", interval: "4h" },

  { symbol: "HYPE", market: "perp", interval: "1h" },
  { symbol: "HYPE", market: "spot", interval: "1h" },
  { symbol: "BTC",  market: "perp", interval: "1h" },
  { symbol: "BTC",  market: "spot", interval: "1h" },

  { symbol: "HYPE", market: "perp", interval: "1d" },
  { symbol: "BTC",  market: "perp", interval: "1d" },
];

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");

// Safety net for a DB that hasn't gone through Logger's migration list yet
// (standalone-script pattern — see scripts/seed-research-log.ts).
db.exec(`
  CREATE TABLE IF NOT EXISTS candles (
    symbol     TEXT    NOT NULL,
    market     TEXT    NOT NULL,
    interval   TEXT    NOT NULL,
    open_time  INTEGER NOT NULL,
    open REAL, high REAL, low REAL, close REAL, volume REAL,
    PRIMARY KEY (symbol, market, interval, open_time)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_candles_lookup ON candles (symbol, market, interval, open_time);
`);

const upsert = db.prepare(`
  INSERT INTO candles (symbol, market, interval, open_time, open, high, low, close, volume)
  VALUES (@symbol, @market, @interval, @open_time, @open, @high, @low, @close, @volume)
  ON CONFLICT (symbol, market, interval, open_time) DO UPDATE SET
    open = excluded.open, high = excluded.high, low = excluded.low,
    close = excluded.close, volume = excluded.volume
`);

async function main(): Promise<void> {
  const info = new InfoClient({ transport: new HttpTransport({ isTestnet: false }) });
  const [spotMeta, spotCtxs] = await info.spotMetaAndAssetCtxs();

  // Perp candles fetched so far this run, keyed by "symbol:interval" — the
  // reference series the matching spot job's sanity check compares against.
  // Relies on JOBS listing each symbol's perp job before its spot job at
  // the same interval (true above; asserted defensively below).
  const perpByKey = new Map<string, FetchedCandle[]>();

  for (const job of JOBS) {
    const coin = resolveCoinId(job.symbol, job.market, spotMeta, spotCtxs);
    if (!coin) {
      console.log(`SKIP ${job.symbol} ${job.market} ${job.interval}: no verified spot leg registered for ${job.symbol}.`);
      continue;
    }

    console.log(`Fetching ${job.symbol} ${job.market} ${job.interval} (coin=${coin})...`);

    let candles: FetchedCandle[];
    try {
      const result = await fetchCandles(info, coin, job.interval, 0, Date.now());
      candles = result.candles;
      if (result.malformed.length > 0) {
        console.warn(`  REFUSED ${result.malformed.length} malformed bucket(s) (T-t didn't match ${job.interval}): ${result.malformed.map((m) => `${new Date(m.t).toISOString()} (${m.bucketMs}ms)`).join(", ")}`);
      }
    } catch (e) {
      console.error(`  FAILED: ${(e as Error).message}`);
      continue;
    }

    if (job.market === "perp") {
      perpByKey.set(`${job.symbol}:${job.interval}`, candles);
    }

    let toWrite = candles;
    if (job.market === "spot") {
      const refCandles = perpByKey.get(`${job.symbol}:${job.interval}`);
      if (!refCandles) {
        console.warn(`  WARNING: no ${job.symbol} perp ${job.interval} fetched yet this run — cannot sanity-check this spot leg. Put the perp job earlier in JOBS.`);
      } else {
        const spotPx = new Map(candles.map((c) => [c.t, c.c]));
        const refPx  = new Map(refCandles.map((c) => [c.t, c.c]));
        const excluded = findSanityExclusions(spotPx, refPx);
        if (excluded.length > 0) {
          const from = new Date(excluded[0]!.open_time).toISOString();
          const to   = new Date(excluded[excluded.length - 1]!.open_time).toISOString();
          console.log(`  EXCLUDED ${excluded.length} bar(s), ${from} -> ${to}: basis vs ${job.symbol} perp exceeded ${SPOT_SANITY_MAX_BPS}bps (stale/placeholder tick, not a real trade).`);
          const sample = excluded.slice(0, 3);
          for (const ex of sample) {
            console.log(`    ${new Date(ex.open_time).toISOString()}  spot=${ex.spotClose}  perp=${ex.refClose}  deviation=${ex.deviationBps.toFixed(0)}bps`);
          }
          if (excluded.length > sample.length) console.log(`    ... and ${excluded.length - sample.length} more`);
          const excludedTimes = new Set(excluded.map((ex) => ex.open_time));
          toWrite = candles.filter((c) => !excludedTimes.has(c.t));
        }
      }
    }

    const tx = db.transaction((rows: typeof toWrite) => {
      for (const c of rows) {
        upsert.run({
          symbol: job.symbol, market: job.market, interval: job.interval,
          open_time: c.t, open: c.o, high: c.h, low: c.l, close: c.c, volume: c.v,
        });
      }
    });
    tx(toWrite);

    if (toWrite.length === 0) {
      console.log(`  -> 0 rows`);
      continue;
    }
    const earliest = toWrite[0]!.t;
    const latest   = toWrite[toWrite.length - 1]!.t;
    console.log(`  -> ${toWrite.length} rows (${new Date(earliest).toISOString()} -> ${new Date(latest).toISOString()})`);

    if (job.symbol === "BTC" && job.market === "perp" && job.interval === "1d" && earliest > BTC_FUNDING_START) {
      console.warn(`  WARNING: BTC perp 1d only reaches ${new Date(earliest).toISOString()}, expected to cover funding history back to ${new Date(BTC_FUNDING_START).toISOString()}.`);
    }
  }

  db.close();
  console.log("\nDone.");
}

main();
