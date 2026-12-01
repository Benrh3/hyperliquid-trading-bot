# Research Log — seed entries

Ten entries covering June–September 2026. Format is fixed: Question, Method,
Result, Verdict, Consequence. Entries are append-only; a later reversal is a
new entry that references the earlier one, never an edit.

Dates marked `~` are approximate and should be confirmed against commit
history before import.

---

## 2026-06-28 — Database growth and the stalled hourly rollup

**Question.** `bot.db` had reached 618MB. What was driving it, and was data
being lost?

**Method.** Table-level size audit, then inspection of the rollup and prune
cutoff logic.

**Result.** `funding_samples` held 4.7M rows, roughly 488MB including
indexes. The hourly rollup had been stalled since 21 June because rollup and
prune shared a single cutoff: prune deleted raw rows older than seven days,
and rollup only processed hours inside the same window, so completed hours
outside it were never aggregated.

**Verdict.** Coupled cutoffs. Not data loss, but data that would have become
unaggregatable.

**Consequence.** Rollup and prune cutoffs decoupled. Write volume cut roughly
7× by restricting `funding_samples` to the top-N coins by open-interest rank —
the same set driving the funding matrix — from ~349 rows per cycle to ~50.

---

## 2026-06-28 — Walk-forward audit

**Question.** Did the walk-forward implementation produce valid out-of-sample
results?

**Method.** Direct audit of segment construction, Sharpe computation and
route authentication.

**Result.** Three defects. Out-of-sample segments were shorter than Trend
Follow's 201-bar warmup, so the strategy never produced parameters. The Sharpe
denominator guard was `std > 0`, admitting near-zero denominators. The route
was admin-gated and so unavailable to public read.

**Verdict.** The mechanism was sound; the boundary conditions were not.

**Consequence.** 250 warmup bars prepended to each segment. Guard tightened to
`std > 1e-10`. Route moved to public read via a whitelist. Date-range presets
added to the backtest UI.

---

## ~2026-07 — Signal replay and the lookahead canary

**Question.** Could the 39 Market signals be used as backtest inputs without
leaking future information?

**Method.** Built a sorted-merge alignment attaching to each candle only the
most recent signal at or before its close. Wrote a CI canary comparing two
arms — an oracle signal stamped at close time versus one stamped past close —
asserting a large win-rate separation between them.

**Result.** The canary caught a real open/close boundary defect on its first
run.

**Verdict.** Lookahead cannot be caught by code review alone. A leaky
backtest looks excellent and is worthless.

**Consequence.** Canary added to CI. `signal-alignment.test.ts` added to
exercise cutoff semantics exhaustively.

---

## ~2026-07 — Funding is a mass point

**Question.** How should an entry threshold on funding rate be constructed?

**Method.** Distribution analysis of HYPE funding over the available history.

**Result.** Funding sits at exactly 1.25e-5/hr in the large majority of hours.
Percentile-based entries are therefore meaningless — most percentiles resolve
to the same value.

**Verdict.** Deviation from the protocol default is the correct signal
construction, not rank within a distribution.

**Consequence.** FundingExtreme built on absolute multiples of the default
rate. Later established that 1.25e-5/hr is Hyperliquid's hardcoded interest
component, which is why the mass point exists.

---

## ~2026-08 — Network provenance

**Question.** Were backtest results built on mainnet data?

**Method.** Traced candle-fetch paths from each UI entry point.

**Result.** All four UI backtest and candle paths were fetching testnet
candles. Every prior result was computed on data unrelated to the market
being traded.

**Verdict.** Network mismatch invalidates results silently — nothing errors,
the numbers simply describe a different world.

**Consequence.** Startup assertions added logging cwd, database path, config,
network and port. Paper bots repointed to price from mainnet. A prior
+$12,301 paper result was identified as an artifact of testnet economics.

---

## 2026-08-17 — Cross-venue funding basis: loss investigation

**Question.** Two delta-neutral paper bots lost $165 and $216 over ~315
periods. Why?

**Method.** Per-bot fee and funding decomposition, then algebraic reduction of
the flip condition.

**Result.** Flip fees accounted for over 99% of costs; the fee-to-revenue
ratio was 63:1 on BTC. The flip condition was
`newSpread >= curSpread * FLIP_HURDLE` where `newSpread` is an absolute
value, so on reversal it reduces to `curSpread <= 0`. The 30% hurdle had no
effect at any value. Reconstruction confirmed 91 of 91 recoverable flips
fired at `curSpread < 0`.

**Verdict.** Not a hedging failure. A sign error producing roughly 200 flips
per bot at $2 each against pennies of funding.

**Consequence.** Flip mechanism marked for deletion rather than tuning.

---

## 2026-08-17 — Hyperliquid's structural interest component

**Question.** Why does 1.25e-5/hr dominate the funding distribution?

**Method.** Read Hyperliquid's funding formula against the observed
distribution; compared to dYdX's configuration.

**Result.** HL funding is `premium + clamp(interest − premium, ±0.05%/hr)`,
with the interest component fixed at 0.01% per 8 hours — 0.00125%/hr, roughly
11% annualised, paid to shorts. Whenever premium sits inside the clamp band
the formula resolves to exactly that constant, which it did in 69% of BTC
hours and 84% of HYPE hours. dYdX cross markets have an interest component of
zero.

**Verdict.** The edge is a protocol constant, not a market dislocation. The
cross-venue bots had been sitting on it and repeatedly flipping away from it.

**Consequence.** Strategy reframed from divergence arbitrage to carry
harvesting. Replay showed static hold at +$12.42 against the live bot's
−$381 over the same window. dYdX BTC's own premium averages ~7%/yr against
the position, leaving ~4.8% net — which identified spot as the better hedge
leg.

---

## 2026-08-20 — Rollup timestamp lookahead

**Question.** Did the backtest see data from the future?

**Method.** Traced `ts_hour` semantics from the rollup writer through
`getMetricTimeSeries` and `attachSignals`.

**Result.** `ts_hour` floors to the start of the bucket it averages, so a row
stamped 14:00 contains samples collected through 14:59. The cutoff predicate
`capturedAt <= closeTime` admitted that row to the candle closing at 14:00 —
up to 59 minutes of future data. Roughly 94% of the backtest window was
rollup-sourced.

**Verdict.** Every FundingExtreme result produced before this date was
contaminated.

**Consequence.** `capturedAt` changed to `ts_hour + HOUR_MS`.
`rollup-timestamp.test.ts` added. The live signal provider changed to a
trailing hourly mean so backtest and live read the same quantity.

---

## 2026-09-23 — Settled funding timestamp convention

**Question.** Does `hour_ts` in `settled_funding` label the settlement event
or the start of the accrual window?

**Method.** For each hour H with both series present, correlated settled[H]
against the mean of predicted polls in [H−1h, H) and separately in
[H, H+1h). Reported Pearson r and mean absolute error per arm, with
independent pair counts. Excluded `hl-backfill` rows from the predicted side
to avoid circular comparison.

**Result.** n ≈ 1,418 per arm. Previous-hour arm: r = 0.543, MAE 0.361e-5.
Current-hour arm: r = 0.787, MAE 0.220e-5. Both metrics agreed.

**Verdict.** `hour_ts` labels the start of the accrual window. The rate is not
knowable until H+1h. The domain expectation — that it marked the payment —
was wrong.

**Consequence.** `SETTLED_OFFSET_MS` set to `HOUR_MS`. Third instance of the
same bug family, so a standing rule was adopted: any timestamped series has
its labelling convention verified empirically before use, never inferred from
the field name.

---

## 2026-09-23 — FundingExtreme: verdict

**Question.** Does FundingExtreme survive the pre-registered criteria?

**Method.** Walk-forward on corrected signals with in-sample parameter
selection, cost sensitivity across four cost levels, regime breakdown, and
P&L recomputed with the top one and top three trades removed.

**Result.** Stitched out-of-sample: 54 trades, −$35.56, Sharpe −0.595.
Excluding the top trade: −$67.18. Excluding the top three: −$101.05, Sharpe
−2.43. Cost sensitivity positive only at 10bps per side, breaking even near
15bps. Fixed parameters outperformed in-sample-selected ones by $60, meaning
the selection process was destroying value.

**Verdict.** Fails. The result is three trades, not a strategy. The
concentration held even in the favourable August window, where three trades
produced 98% of a positive result.

**Consequence.** Development stopped; shadow bot left running as a live
check. Attention moved to perpetual-versus-spot carry, which requires no
prediction, no candle data, and has 39 months of settled funding behind it.

---

## Open at time of writing

- Perpetual-versus-spot carry replay — not yet run
- Backtest candle window is rolling, so results are not reproducible across
  dates; candles need persisting and windows pinning
- BTC settled funding appears 8-hourly before ~May 2023; cadence must be
  established before use
- `snapshot-poller-live` restart loop unexplained
