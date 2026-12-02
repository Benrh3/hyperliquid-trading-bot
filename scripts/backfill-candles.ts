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
// UBTC's first 11 days after its 2025-02-03 listing contain corrupted,
// non-market placeholder candles — rows before SPOT_LEG_BACKFILL_START are
// skipped, never stored.
//
// Usage:
//   npx tsx scripts/backfill-candles.ts
//   DB_PATH=/path/to/bot.db npx tsx scripts/backfill-candles.ts

import Database from "better-sqlite3";
import { resolve } from "path";
import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { fetchCandles, resolveCoinId, SPOT_LEG_BACKFILL_START, type Market } from "../src/candle-loader.js";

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

  for (const job of JOBS) {
    const coin = resolveCoinId(job.symbol, job.market, spotMeta, spotCtxs);
    if (!coin) {
      console.log(`SKIP ${job.symbol} ${job.market} ${job.interval}: no verified spot leg registered for ${job.symbol}.`);
      continue;
    }

    const skipBefore = job.market === "spot" ? SPOT_LEG_BACKFILL_START[job.symbol] : undefined;
    const startTime = skipBefore ?? 0;

    console.log(`Fetching ${job.symbol} ${job.market} ${job.interval} (coin=${coin})${skipBefore ? ` from ${new Date(skipBefore).toISOString()}` : ""}...`);

    let candles;
    try {
      candles = await fetchCandles(info, coin, job.interval, startTime, Date.now());
    } catch (e) {
      console.error(`  FAILED: ${(e as Error).message}`);
      continue;
    }

    const tx = db.transaction((rows: typeof candles) => {
      for (const c of rows) {
        upsert.run({
          symbol: job.symbol, market: job.market, interval: job.interval,
          open_time: c.t, open: c.o, high: c.h, low: c.l, close: c.c, volume: c.v,
        });
      }
    });
    tx(candles);

    if (candles.length === 0) {
      console.log(`  -> 0 rows`);
      continue;
    }
    const earliest = candles[0]!.t;
    const latest   = candles[candles.length - 1]!.t;
    console.log(`  -> ${candles.length} rows (${new Date(earliest).toISOString()} -> ${new Date(latest).toISOString()})`);

    if (job.symbol === "BTC" && job.market === "perp" && job.interval === "1d" && earliest > BTC_FUNDING_START) {
      console.warn(`  WARNING: BTC perp 1d only reaches ${new Date(earliest).toISOString()}, expected to cover funding history back to ${new Date(BTC_FUNDING_START).toISOString()}.`);
    }
  }

  db.close();
  console.log("\nDone.");
}

main();
