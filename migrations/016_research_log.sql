-- Research log: append-only investigation entries and essays.
-- Written by admin via POST /research. Never updated or deleted.
-- Revisions create a new row with supersedes_id pointing to the prior entry.
CREATE TABLE IF NOT EXISTS research_entries (
  id             INTEGER PRIMARY KEY,
  entry_date     TEXT    NOT NULL,     -- ISO date of the investigation, e.g. '2026-08-15'
  created_at     INTEGER NOT NULL,     -- unix ms when the row was written
  kind           TEXT    NOT NULL,     -- 'log' | 'essay'
  title          TEXT    NOT NULL,
  slug           TEXT    NOT NULL UNIQUE,
  question       TEXT,                 -- log entries: what was asked
  method         TEXT,                 -- log entries: how it was investigated
  result         TEXT,                 -- log entries: what was found
  verdict        TEXT,                 -- log entries: passed | failed | inconclusive | superseded
  consequence    TEXT,                 -- log entries: what changes as a result
  body           TEXT,                 -- essays only: markdown body
  supersedes_id  INTEGER REFERENCES research_entries(id),
  tags           TEXT                  -- comma-separated, e.g. 'funding,backtest'
);
CREATE INDEX IF NOT EXISTS idx_re_date ON research_entries (entry_date DESC);
CREATE INDEX IF NOT EXISTS idx_re_kind ON research_entries (kind);
