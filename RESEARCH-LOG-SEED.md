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

---

## 2026-12-01 — Does any market signal predict HYPE's price?

**Question.** The Market section scores roughly 25 signals against forward
returns at 4h, 24h, 72h and 168h. Does any of them have demonstrated predictive
power?

**Method.** Reviewed the Signals scorecard on testnet. Recomputed significance
using an effective sample size, n_eff ≈ n ÷ horizon, to correct for the fact
that forward-return windows sampled hourly overlap almost completely — at a
168-hour horizon, consecutive observations share 167 of their 168 hours.

**Result.** Four signals clear the site's |IC| ≥ 0.10 gate. Three of those four
carry the opposite sign to the direction declared for them in the Glossary:
`lsr_binance_top_pos` (mapped bullish, measured −0.259 at 72h and −0.349 at
168h), `cvd_perp_24h` (mapped bullish, measured −0.112 at 24h) and
`cex_liq_long_24h` (mapped bearish, measured +0.165 at 72h). The fourth,
`af_buy_hype_window`, is correctly signed at +0.119 / +0.121.

After the overlap correction the largest t-statistic anywhere on the board is
about 1.9. With roughly 100 simultaneous tests (25 signals × 4 horizons), a
Bonferroni-corrected 5% threshold needs about 3.5.

A separate consistency failure: `cex_liq_long_24h` and `cex_liq_short_24h` both
show positive IC at 72h. Long and short liquidations are opposite events; if
both predict price up, the measure is tracking volatility rather than direction.

**Verdict.** No signal is proven. The |IC| ≥ 0.10 gate measures magnitude, not
significance; the ✓ shown against `af_buy_hype_window` is premature.

**In plain terms.** Nothing in the Market section has yet earned the right to
drive a trade. The scorecard is working correctly — it is honestly reporting
that five months of data is not enough to prove anything, which is the result
you would expect and not a defect.

**Consequence.** Display n_eff alongside n on the scorecard. Replace the ✓ rule
with a t-statistic computed on n_eff and corrected for multiple testing. Until a
signal clears that gate it is a diagnostic, not a decision input. The Summary
page's bullish/bearish driver chips are to read the *measured* sign rather than
the declared mapping — the two currently disagree on `cvd_perp_24h` and on the
whole long/short-ratio family, and the Summary page is the one that is wrong.

---

## 2026-12-01 — Funding does not predict direction, and that is the useful finding

**Question.** Does the Hyperliquid funding rate predict HYPE's subsequent price?

**Method.** Spearman IC of `funding_rate` against forward returns at four
horizons, n ≈ 17,200 hourly pairs — roughly two years, and about 4.5× the sample
available for any other scored signal.

**Result.** IC of −0.004, +0.002, +0.017 and −0.001. Indistinguishable from zero
at every horizon, on the best-powered test on the board.

**Verdict.** Funding carries no directional information for HYPE. This
reproduces the August FundingExtreme audit (ex-top-3 P&L −$101.05, Sharpe −2.43)
from different data and a different method, which is the strongest form of
confirmation available here.

**In plain terms.** Trying to guess which way the price will move from the
funding rate does not work, and we now have two independent demonstrations of
that. But funding is still money that changes hands every hour, and collecting
it does not require guessing anything.

**Consequence.** Funding-as-signal is closed and should not be reopened without
new evidence. Funding-as-income stays open: the structural interest component
(1.25e-5/hr, 10.95%/yr, paid by longs to shorts) is a rule in the exchange's
code, not a forecast. Research effort moves from FundingExtreme to delta-neutral
carry, starting with `scripts/perp-spot-carry.ts`, which is written and has
never been run.

---

## 2026-12-01 — Market section coverage audit

**Question.** Which parts of the Market section are actually carrying live data?

**Method.** Visual walkthrough of all twelve sub-tabs on testnet.

**Result.** Fully populated: Leverage (20 tiles), Microstructure, Signals, Data,
Glossary. Partly populated: Order Flow (about 14 of 25 tiles empty — all TWAP
tiles, AF USDC, active TWAPs), Liquidations (CEX pool populated; the entire
Hyperliquid pool is empty). Largely empty: On-chain, Supply, Time Machine. Five
scored signals have no data at all: `twap_spot_sell_hype`, `cex_inflow_hype`,
`cex_net_flow_hype`, `unstake_q_delta`, `cex_balance_delta`. Several charts
render as empty frames.

Also recorded: HL perp open interest for HYPE is 19.1M against 8.7M across
Binance, Bybit and OKX combined. The Data tab shows a 37-minute gap in snapshot
coverage, and its subtitle claims hourly snapshots while rows arrive about once
a minute.

**Verdict.** The section is roughly half instrumented. The dead half is
concentrated in on-chain, supply and TWAP metrics — the ones that depend on an
indexer and a watched-wallet set that were never finished.

**In plain terms.** The parts that read the exchange directly work. The parts
that need extra plumbing do not, and they have been quietly showing dashes for
months.

**Consequence.** Either finish the indexer or mark those tiles explicitly as not
yet instrumented, so a blank tile is never ambiguous between "no data" and
"broken". Hyperliquid's own liquidation pool is the highest-value gap, because
it is the venue actually traded.

---

## 2026-12-01 — Cross-venue funding basis bots retired

**Question.** Should the cross-venue funding basis bots continue running?

**Method.** Diagnosis completed August 2026: the flip hurdle is inert. Because
`newSpread` is computed as an absolute value while `curSpread` is signed, the
condition `newSpread >= curSpread * FLIP_HURDLE` reduces to `curSpread <= 0`.
The 30% hurdle never applies at any value, so the bot flips on noise and pays
4 × taker fee each time.

**Result.** Left running after diagnosis. By 1 December the HYPE paper bot had
reached −$1,972.31 over 2,902 periods, from −$216 over 315 periods in August —
a constant bleed of about $0.68 per period, sustained for three months after the
cause was known.

**Verdict.** Retired.

**In plain terms.** We found out why this was losing money in August and then
left it running until December, where it lost nine times as much again. The
diagnosis was not the fix.

**Consequence.** Paper bots retired. Two live cross-venue bots (SOL and HYPE)
remain in the fleet at 0 periods and must not be started: they run the same
flip logic. A finding is not actioned until the thing it describes has changed
state.

---

## 2026-12-03 — Funding P&L was accrued from the predicted rate, not settled

**Question.** `CrossVenueFundingBasis` reports funding earnings via
`capturedFunding`/`fundingDirection` on `BotState`. Is that figure built from
HL/dYdX's settled funding, or from the live predicted rate?

**Method.** Traced every funding-accrual path in the codebase. Compared HL's
`settled_funding` against `funding_samples_hourly` (the predicted-rate poll
average) for HYPE over the trailing 90 days, read directly from the server's
database.

**Result.** `poll()` accrued `(shortRate − longRate) × notional × n` using
`Venue.getFundingRate()` — HL's live `funding` field and dYdX's
`nextFundingRate`, both predicted, never settled. No live code path read
`settled_funding` at all. Over 2,161 paired hours: mean absolute difference
4.0e-6/hr ($0.004/hr on $1,000 notional), net cumulative −$0.41 over 90 days
(near-zero only because errors cancel), sum of absolute differences $8.65,
max single-hour difference $0.23 (≈18.6× the typical $0.0125/hr mass-point
payment), and predicted and settled disagreed in **sign** in 193 of 2,161
hours (8.9%). Separately, `partialAccrual` in `getBotState()` linearly
extrapolated the live rate across the current, incomplete hour and folded it
into `unrealisedPnl`/`sessionPnl`/`equity` on every poll — a continuous,
smaller-scale instance of the same mistake. `scripts/refresh-settled-
funding.ts`, the only thing keeping `settled_funding` current, was scheduled
nowhere — no PM2 entry, no crontab line — and was ~30 hours stale on the
server; dYdX's settled data specifically was ~3.5 months stale, last touched
by a one-off backfill script that was never made incremental or scheduled.

**Verdict.** Not a rounding issue. The sign is wrong in roughly 1 of every 11
hours, and the strategy's own flip decision compares these same live
predicted rates — the number that was wrong and the decision that was wrong
shared a root cause.

**In plain terms.** The bot's dashboard P&L was a live guess dressed up as a
result. Over a long enough window the guess nets out close to the real
number, but at any given moment — and outright in 1 of every 11 hours — it
could show the opposite of what actually happened.

**Consequence.** Accrual rewritten to read `settled_funding` exclusively,
hour-by-hour, pausing at the first hour not yet settled rather than guessing.
`partialAccrual`/`unrealisedPnl` removed outright — there's no honest live
estimate for an hour that hasn't settled. `BotState.settledThrough` added and
rendered plainly on the Bots page card and detail panel, replacing the single
blended live-looking P&L number. `refresh-settled-funding.ts` generalized to
cover dYdX incrementally (it previously only refreshed HL) and scheduled
hourly via cron on both deployments — the actual prerequisite, since a
correct accrual method reading a stale table is still wrong, just wrong more
slowly. `cv_bot_state` gained an `accrual_method` column
(`'predicted-legacy'` default, `'settled'` on every write going forward);
existing `captured_funding` values — including the −$1,972.31/2,902-period
figure cited in the entry above — were left untouched, not recomputed, so
that entry stays verifiable against this exact row. (Also fixed in passing:
`015_settled_funding.sql` had never been in `Logger`'s applied-migrations
list, despite three scripts depending on the table existing.)

The flip decision itself (`aIsHigh`, which venue is short/long) was
deliberately left reading the live predicted rate. The 8.9% sign-mismatch
rate is a second, independent reason this strategy bled money — on top of
the dead flip-hurdle already diagnosed in August — but the strategy is
retired; making its decision logic more correct isn't worth building.
Recorded here, not accommodated.

Correction to the entry above: it states two live bots (SOL and HYPE)
remained armed at 0 periods. Checked both servers directly for this entry —
only one live cross-venue bot currently exists (`cv-mqt5ufeoix7`, HYPE,
testnet); no SOL cross-venue bot is present in either environment's
`bots.json`, apparently already removed between that entry's writing and
this one. The HYPE bot has been deleted from the fleet per this session.
