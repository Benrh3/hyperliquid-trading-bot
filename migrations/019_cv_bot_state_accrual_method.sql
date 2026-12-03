-- Marks which accrual method produced a cross-venue bot's captured_funding.
-- 'predicted-legacy': accrued from Venue.getFundingRate() (the live/predicted
--   rate) — the defect documented in the 2026-12 research log entry on
--   predicted-vs-settled funding divergence. Existing rows get this value via
--   the column default; their captured_funding is frozen as-is, never
--   recomputed or zeroed — the research log's cited $-1,972.31/2,902-period
--   figure must stay reproducible from this exact row.
-- 'settled': accrued from settled_funding only, hour-by-hour, going forward
--   from this migration.
ALTER TABLE cv_bot_state ADD COLUMN accrual_method TEXT NOT NULL DEFAULT 'predicted-legacy';
