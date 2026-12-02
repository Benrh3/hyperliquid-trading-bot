-- General OHLCV candle store for Hyperliquid perp/spot markets.
-- Populated by scripts/backfill-candles.ts via info.candleSnapshot().
--
-- TIMESTAMP CONVENTION (same bug family as the rollup lookahead and the
-- settled_funding hour_ts convention — see research log 2026-09-23
-- "Settled funding timestamp convention" and 2026-08-20 "Rollup timestamp
-- lookahead"):
--
--   open_time is the START of the bucket. A row with open_time=14:00 and
--   interval='1h' covers [14:00:00, 15:00:00) — its close is NOT KNOWN
--   until 15:00:00. Hyperliquid's candleSnapshot returns both `t` (bucket
--   start) and `T` (bucket end) per candle; the loader stores `t` as
--   open_time and asserts `T - t` equals the interval's millisecond length
--   on every row (see src/candle-loader.ts). Never read a row's close as
--   available before open_time + interval.
CREATE TABLE IF NOT EXISTS candles (
  symbol     TEXT    NOT NULL,  -- "HYPE" | "BTC"
  market     TEXT    NOT NULL,  -- "perp" | "spot"
  interval   TEXT    NOT NULL,  -- "1h" | "4h" | "1d"
  open_time  INTEGER NOT NULL,  -- epoch ms, bucket START
  open       REAL,
  high       REAL,
  low        REAL,
  close      REAL,
  volume     REAL,
  PRIMARY KEY (symbol, market, interval, open_time)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_candles_lookup ON candles (symbol, market, interval, open_time);
