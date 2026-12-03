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

---

## 2026-12-02 — The snapshot poller had been restarting 12,591 times

**Question.** Both snapshot pollers showed ~218MB resident memory with uptimes
of twenty seconds. Had the August memory leak returned?

**Method.** Read the `[snapshot-poller] heap N.N MB` log added in August, then
compared it against what pm2 reports and against the configured
`max_memory_restart`.

**Result.** No leak. Heap is flat at 109–114MB across every cycle; the August
fix is holding exactly as designed.

The cap was the problem. `max_memory_restart` was set to 128M by comparing V8
*heap* (~110MB) against pm2's limit — but pm2 measures *resident set size*, and
healthy RSS for this process is ~218MB. The cap was therefore set below normal
operation and had been killing the poller continuously ever since:
**12,591 restarts on testnet, 20,204 on live**, with `unstable_restarts` at 0.

Raised to 512M rather than 256M: the August leak reached 238MB before climbing
further, which sits too close to normal RSS to distinguish a leak from a busy
cycle. The heap log is the real leak detector; the memory cap is a backstop
against a runaway, not a tripwire at normal load.

One operational note: `pm2 restart` reads from pm2's stored process registry,
not from `ecosystem.config.cjs`. Editing the config and restarting silently
keeps the old value. `pm2 delete` followed by `pm2 start ecosystem.config.cjs`
is required.

**Verdict.** A unit mismatch between heap and RSS, live for months.

**In plain terms.** The alarm was set to go off below the engine's normal
running temperature, so it went off constantly and nobody noticed it was the
alarm that was wrong rather than the engine.

**Consequence.** Any memory threshold must state which measurement it applies
to. More broadly: a process in a restart loop with `unstable_restarts` at 0
looks healthy in every summary view, because pm2 reports it as online. Restart
*count* needs watching, not just status.

---

## 2026-12-02 — Hour coverage was fine; what was inside each hour was not

**Question.** Did 12,591 poller restarts leave holes in the captured market
data, and does that undermine the Signals scorecard?

**Method.** Counted distinct hours present in `snapshot_metrics_hourly` over the
trailing 90 days, then counted samples *within* each hour, then traced a
representative scored signal from raw rows through to its scorecard `n`.

**Result.** Hour-level coverage is near-perfect: 2,158 of 2,160 possible hours,
99.9%. The restart storm blew almost no holes in which hours have a row.

Within-hour depth is badly degraded. `perp_mark_px` averages **15.2 samples per
hour** against an expected ~60 at roughly per-minute cadence, and **347 hours —
16% — contain exactly one sample.** The poller typically landed a single
snapshot, created the hourly row, and died again. An hourly average computed
from one sample is a point estimate wearing an average's label.

Tracing `book_spread_bps` (n=3,939): 3,995 non-null rows across a span that
would be 4,082 hours if contiguous, so ~2.1% genuinely missing. The drop to
3,939 scored pairs is mostly no-lookahead truncation, not gap survivorship.

**Verdict.** The scorecard's sample counts are honest. The values those counts
sit on top of are noisier than their label implies.

**In plain terms.** The table looked complete and was. What was wrong was the
quality of each entry, not whether entries existed — which is the harder kind of
data problem to spot, because nothing looks missing.

**Consequence.** Three conclusions separate cleanly. The carry result is
unaffected: it reads `settled_funding` and `candles`, both from Hyperliquid's
history APIs, and touches the poller nowhere. The funding null is unaffected:
`funding_rate` carries n=17,403 because it is backfilled independently. Every
other scored signal is poller-fed, and those null ICs are now qualified — see
the pre-registered prediction below.

---

## 2026-12-02 — PRE-REGISTERED: what should happen to the ICs once the poller stays up

**Question.** Noise in a predictor biases measured correlation toward zero.
Poller-fed signal values were often computed from a single sample per hour. Were
the scorecard's near-zero ICs caused by genuine absence of signal, or partly by
measurement noise in the signals themselves?

**Method.** This entry is written *before* the answer is available, so the later
result is a test rather than an explanation. The baseline is the scorecard as it
stands on 2026-12-02, captured as a CSV export rather than transcribed by hand —
a figure read off a screenshot and written into this log as fact has already
caused one correction this week.

Two tests, in order of usefulness.

**Primary — subsampling, runnable immediately.** The attenuation effect can be
measured directly from data already held, without waiting. For the 84% of hours
that contain more than one raw sample, compute each signal's IC twice: once from
the full hourly average, and once from a single randomly chosen sample per hour.
The difference between the two is the attenuation effect, measured rather than
inferred. Repeat across several random draws to get a spread rather than a point
estimate. This requires the raw per-sample rows, not just the hourly rollup.

**Secondary — forward comparison, slow and low-powered.** Once clean capture has
accumulated, compute IC separately over the pre-fix and post-fix windows rather
than looking at the blended full-history figure. Note in advance that this test
is weak: 90 days of clean data gives n_eff ≈ 90 at the 24h horizon, so a
standard error around 0.105. It can detect a large attenuation effect and will
be silent about a small one. A null result here is not evidence of absence, and
should not be written up as though it were.

For both tests, `funding_rate` is the control: it is backfilled independently of
the poller and should not move.

**Result.** Pending.

**Verdict.** Pending.

**In plain terms.** If the signals were being measured badly, cleaning up the
measurement should make any real relationship easier to see. If there was never
a relationship, nothing changes. We are writing down which we expect so we can't
talk ourselves into either answer afterwards.

**Prediction, committed in advance.** In the subsampling test, single-sample
ICs will come out *smaller in magnitude* than full-average ICs for poller-fed
signals, and the size of that gap is the amount by which the August–December
scorecard was attenuated. In the forward comparison, if attenuation was
material, poller-fed |IC| values will increase — not necessarily to
significance, but measurably away from zero.

`funding_rate` should show no gap in either test. A move in the control would
invalidate the comparison and mean something else changed.

**Consequence.** On re-measurement, append a new entry reporting the outcome
against this prediction. Do not edit this one. If |IC| values rise, the August
through December scorecard readings were attenuated and should be treated as
lower bounds, not as measurements.

---

## 2026-12-01 — Delta-neutral HYPE carry survives basis drift

**Question.** The perp-spot carry replay measured funding income only, which
made every window unfalsifiably positive. Does the strategy survive once the
basis term — the drift between perp and spot prices — is included?

**Method.** Built a persisted `candles` table (symbol, market, interval,
open_time; bucket-start convention with a lookahead canary) and backfilled HL
perp and spot candles at 4h over the full reach, 1h over the trailing 208 days.
Added `basis = (perp − spot) / spot`, marked to market through the hold rather
than taken at entry and exit alone. Made the capital base explicit: $1,000 spot
plus $200 perp margin at 5× leverage, and annualised against the $1,200 total
rather than one-side notional.

**Result.** 4h coverage was 4,361 of 4,361 perp bars (100%) across 726 days.
Entry basis 11.9bps, exit basis −5.3bps. Funding alone returned +$393.23;
funding plus basis, marked to market, returned +$393.69. Basis contributed
**+$0.46 over two years**.

The worst 30-day window including basis moves is **+$0.90**, and the worst
90-day window +$13.63. There was no losing month in 726 days.

Trailing twelve months returns 8.00% against $1,200 of capital; trailing six
months 8.88%. The full-window 16.47% is inflated by HYPE's post-launch funding
regime and is not the planning number.

Sampling resolution was validated rather than assumed: basis computed at 4h and
at 1h over the same 208-day window differed by 2.77bps of notional.

**Verdict.** The strategy holds. Basis drift, the one term that could have
killed it, is a rounding error on HYPE.

**In plain terms.** The exchange pays you a small fee every hour for being on
the short side. You cancel out the price risk by owning the coin as well. What
is left over is the fee, and after two years of data the only thing that could
have eaten it turned out to be worth 46 cents.

**Consequence.** Delta-neutral HYPE carry becomes the first strategy in this
project cleared for real money. Two open items before it runs: the replay models
a single buy-and-hold with no rebalancing, so the cost of trimming the hedge as
price moves is unmeasured and is the last unknown in the 8%; and bots currently
record earnings from predicted rather than settled funding rates, which must be
fixed first, because funding is this strategy's entire P&L.

---

## 2026-12-01 — The structural interest component, confirmed from data

**Question.** Hyperliquid's funding formula is
`F = premium + clamp(interest − premium, ±0.05%/hr)` with interest hardcoded at
0.01% per 8 hours. Worked through, that pins `F` to exactly 1.25e-5/hr unless
the premium escapes a ±0.05%/hr band. Does the data show that?

**Method.** Histogram of every settled hourly funding rate, bin width 0.25e-5,
across 17,434 HYPE hours and 30,626 BTC hours.

**Result.** A single enormous spike at the predicted value with thin tails
either side.

| | Exactly 1.25e-5 | Below | Above |
| --- | --- | --- | --- |
| HYPE | 67.0% | 13.4% (avg −0.54e-5) | 19.6% (avg +7.61e-5) |
| BTC | 52.1% | 28.1% (avg −0.25e-5) | 19.8% (avg +5.08e-5) |

**Verdict.** The mechanism is confirmed. Two-thirds of HYPE's hours pay the
structural rate exactly, by exchange rule.

**In plain terms.** The thing we theorised in August is now visible in the data
as a single spike on a chart. Most hours, the rate is not a market price at all
— it is a constant written into the exchange's code.

**Consequence.** The 10.95%/yr structural component is a mode, not a floor:
excursions happen in both directions when the perp decouples from spot by more
than 0.05%/hr, and HYPE's early-2026 months ran below the pin. Any carry sizing
must assume the mode, not guarantee it.

---

## 2026-12-01 — BTC carry ruled out: the spot leg's counterparty is the venue

**Question.** Hyperliquid has no native BTC spot market. Can BTC delta-neutral
carry be executed on a single venue, and should it be?

**Method.** Identified the available BTC-pegged spot tokens and verified listing
dates against earliest-candle timestamps at two resolutions. Measured the peg
against BTC perp directly from candle data. Checked bridge custody arrangements
and published verification.

**Result.** Two BTC-pegged spot tokens exist. XBTC (coin id @1195) first traded
2026-11-26 and is five days old. UBTC (Unit BTC, token index 197, coin id @142)
listed 2025-02-03 and is the usable one.

So single-venue execution is technically possible — short BTC perp, long UBTC
spot, no CEX hedge leg. But UBTC is a wrapped token held in a 2-of-3 MPC
custodial bridge among Unit, **Hyperliquid Labs** and Infinite Field. No proof
of reserves. No named audit. "1:1" and "reserve" do not appear in Unit's own
documentation.

The peg is tight in steady state: mean 0.02bps against BTC perp, standard
deviation 6.75bps, one 101.6bps outlier across 22 months. Liquidity is thin —
$27.6M daily volume against $4.55B on the BTC perp, roughly 165×.

With basis included, BTC carry returns +6.57% annualised and has a worst 30-day
window of **−$3.40**, against HYPE's +$0.90.

**Verdict.** Not traded. The disqualifying fact is that Hyperliquid Labs is one
of the three bridge signers: the hedge's counterparty is the venue the other leg
trades on.

**In plain terms.** To do this trade on Bitcoin you would have to hold an IOU
for Bitcoin, in a vault that Hyperliquid itself part-controls, while betting
against Bitcoin on Hyperliquid. The whole point is that the two sides cancel.
If Hyperliquid fails, both sides break together — so the position would not be
hedged, it would only look hedged, which is worse. The pay for that is 4.7% a
year.

**Consequence.** The strategy narrows to HYPE and other HL-native spot assets,
where the spot leg is the real token on its own chain with no custodian. Revisit
BTC only if Unit publishes proof of reserves and a named audit. Peg stability is
not evidence either way: a custodial bridge does not drift, it fails, and the
distribution of daily deviations says nothing about that event.

---

## 2026-12-01 — Hyperliquid's candle API caps at ~5,000 rows, and the canary that caught itself

**Question.** The backtest window has been a rolling ~5,000-candle cap that
slides forward daily, making results irreproducible across dates. Where does
that number come from, and what can a persisted candle store actually hold?

**Method.** Probed `candleSnapshot` per market and interval with full
pagination, recording rows returned and earliest timestamp reached.

**Result.** A flat ~5,000-row cap per pagination chain, applied identically
regardless of coin or market. The server returns genuinely empty past that point
even where daily data proves the exchange holds more.

| Market | Interval | Rows | Earliest reached |
| --- | --- | --- | --- |
| HYPE perp | 1h | 5,000 (capped) | 2026-05-07 |
| HYPE perp | 4h | 4,361 | 2024-12-05 (genesis) |
| HYPE spot | 4h | 4,398 | 2024-11-29 |
| BTC perp | 4h | 5,001 (capped) | 2024-08-20 |
| UBTC spot | 4h | 3,934 | 2025-02-14 (post-exclusion) |

At 1h that is ~208 days for any market, by API limit rather than data
availability. Multi-year history is only reachable at 4h or coarser.

Two further findings. UBTC's first 69 4h bars, 2025-02-03 to 2025-02-14, carry
flat placeholder closes of 6969696 and 7979573 against a BTC perp range of
94k–102k — deviations of 670,000 to 830,000 bps. These are now excluded by rule
(`findSanityExclusions`, any spot candle whose basis against its own perp
exceeds 2000bps) rather than by a hardcoded date, and the exclusion is printed
in the output at both write and read time, including when it is zero.

And the lookahead canary's own invariant was wrong. It asserted
`T − t === intervalMs`; HL's `T` is the bucket's inclusive last millisecond, so
every real candle has `T − t === intervalMs − 1`. Run against live data it
flagged 100% of candles malformed — 5,001 of 5,001 BTC perp, 4,003 of 4,003
UBTC spot — and would have refused to store a single row on every market.

**Verdict.** The rolling 5,000-candle window was never an arbitrary choice. It
is the API ceiling surfacing in the data layer.

**In plain terms.** The exchange will only hand over about 5,000 price bars at a
time, however you ask. Hourly bars that is seven months; four-hourly bars it is
two and a half years. That is why backtests kept sliding, and it is a constraint
to pin rather than a bug to fix.

**Consequence.** The candle store is a mixed-resolution fill of one table: 4h
for the analysis window, 1h for the recent 208 days, 1d for long-range charting.
Queries must never silently return one resolution in place of another, and
coverage is reported every run. The canary episode is recorded because it failed
*safely* — a wrong validator produced an empty table and a visible "no data"
rather than a plausible wrong number. Validators get the same scrutiny as the
code they guard.

---

## 2026-12-01 — Signal scorecard gate replaced with a significance test

**Question.** The scorecard's |IC| ≥ 0.10 gate had awarded a pass to
`af_buy_hype_window`. Does any signal survive a real significance test?

**Method.** Replaced the magnitude gate with a two-tailed test on the
Fisher-transformed IC, computed on effective sample size
`n_eff = floor(n / horizon_hours)` to correct for hourly-sampled forward-return
windows that overlap almost completely, with a Bonferroni-corrected critical
value for simultaneous tests. `n_eff` and `z` now display beside `n` in every
cell, and the banner prints the live `n_tests` and `z_crit`.

**Result.** With `n_tests = 112` and `z_crit = 3.51`, **every signal at every
horizon now reads "warming"**. The pass against `af_buy_hype_window` is gone, as
are all "check dir" flags.

**Verdict.** Correct, not a regression. Nothing in the Market section has
demonstrated predictive power.

**In plain terms.** The old test only asked whether a number was big. The new
one asks whether it is big enough to not be luck, given how few genuinely
independent observations there are and how many things are being tested at once.
Under that test, nothing passes.

**Consequence.** No market signal drives a trade. A signal is promoted from
diagnostic to decision input only by clearing this gate. The gate is computed at
render time from the live cell set, so it tightens automatically as more signals
come online.
