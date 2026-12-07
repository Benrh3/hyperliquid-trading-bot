-- Most-recent walk-forward aggregate, used by the Overview "Best Strategy" tile.
-- Previously held in a module-level variable backed by a flat JSON file
-- (data/wf-cache.json, a relative path outside data/bot.db's backup coverage).
-- Single row (id = 1), upserted on every walk-forward run.
CREATE TABLE IF NOT EXISTS wf_cache (
  id                   INTEGER PRIMARY KEY CHECK (id = 1),
  strategy_id          TEXT NOT NULL,
  strategy_name        TEXT NOT NULL,
  coin                 TEXT NOT NULL,
  mean_oos_sharpe      REAL NOT NULL,
  mean_oos_return_pct  REAL NOT NULL,
  pct_beat_bh          REAL NOT NULL,
  run_at               INTEGER NOT NULL
);
