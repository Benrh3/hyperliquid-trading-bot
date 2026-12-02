// scripts/perp-spot-carry.ts
// Perp-vs-spot carry replay: short HL perp + long spot.
// P&L = settled funding on notional minus round-trip fees.
// Runs for HYPE and BTC separately.
//
// Position structure:
//   • Short HL perp at $NOTIONAL
//   • Long spot at $NOTIONAL (fully delta-hedged)
//   • When funding > 0: longs pay shorts — we receive funding
//   • When funding < 0: shorts pay longs — we pay funding
//   • Fees: 4 × TAKER_FEE × NOTIONAL (open: perp + spot, close: perp + spot)
//
// Capital base (change 3):
//   Spot leg:   full $NOTIONAL (no leverage)
//   Perp leg:   NOTIONAL / LEVERAGE (initial margin only)
//   Total:      NOTIONAL × (1 + 1/LEVERAGE)
//   At 5×:      $1,000 spot + $200 perp margin = $1,200 total per $1k notional
//
// Annualisation (change 5):
//   Denominator = observed hours in DB, NOT calendar span.
//   Missing hours are data-quality gaps; treating them as zero-funding hours
//   understates the true annualised rate.
//
// Basis P&L (changes 1–2): read from the `candles` table (migration 018),
//   populated on the server by scripts/backfill-candles.ts — NOT fetched
//   live. 4h is the analysis resolution: it reaches full history for both
//   legs on both coins (HYPE perp/spot since ~Nov 2024, BTC perp since at
//   least Aug 2024, UBTC spot since Feb 2025 — the real constraint on BTC
//   basis coverage). 1h candles are only available for HL's trailing
//   ~208-day candleSnapshot row cap, so they're used purely to validate the
//   4h estimate, not as the primary series — see src/candle-loader.ts.
//   Hours/bars without both a perp and spot close are excluded from every
//   sum, never zero-filled; a partial funding bucket (missing even one of
//   its constituent hours) is dropped whole rather than partially summed.
//   BTC's spot leg is UBTC (Hyperliquid has no native BTC spot market) —
//   see src/candle-loader.ts for the liquidity and custody caveats that
//   come with that choice. Every spot leg is re-validated here against its
//   own perp close (src/candle-loader.ts findSanityExclusions) before use —
//   defense in depth against stale rows written by an older backfill run —
//   and coverage/exclusions are printed explicitly, never silent.
//
// Usage:
//   npx tsx scripts/perp-spot-carry.ts
//   DB_PATH=/path/to/bot.db npx tsx scripts/perp-spot-carry.ts

import Database from "better-sqlite3";
import { resolve } from "path";
import { INTERVAL_MS, findSanityExclusions, SPOT_SANITY_MAX_BPS } from "../src/candle-loader.js";

const DB_PATH    = process.env["DB_PATH"] ?? resolve(process.cwd(), "data/bot.db");
const NOTIONAL   = 1_000;        // $1,000 per side
const TAKER_FEE  = 0.0005;       // 5bps taker
const LEVERAGE   = 5;            // perp leg initial margin = NOTIONAL / LEVERAGE
const HOUR_MS    = 3_600_000;
const COINS      = ["HYPE", "BTC"] as const;

// Capital base at stated leverage
const SPOT_CAPITAL = NOTIONAL;                        // spot: fully funded
const PERP_MARGIN  = NOTIONAL / LEVERAGE;             // perp: margin only
const TOTAL_CAPITAL = SPOT_CAPITAL + PERP_MARGIN;     // total capital deployed

const db = new Database(DB_PATH, { readonly: true });

// ── Utilities ─────────────────────────────────────────────────────────────────

function rollingWorst(
  rates: number[],
  window: number,
): { worst: number; fromIdx: number; toIdx: number } {
  if (rates.length === 0) return { worst: 0, fromIdx: 0, toIdx: 0 };
  const W = Math.min(window, rates.length);

  let windowSum = 0;
  for (let i = 0; i < W; i++) windowSum += rates[i]!;

  let worst = windowSum, worstFrom = 0, worstTo = W - 1;

  for (let i = W; i < rates.length; i++) {
    windowSum += rates[i]! - rates[i - W]!;
    if (windowSum < worst) {
      worst = windowSum;
      worstFrom = i - W + 1;
      worstTo   = i;
    }
  }
  return { worst: worst * NOTIONAL, fromIdx: worstFrom, toIdx: worstTo };
}

function longestNegRun(rates: number[]): { length: number; fromIdx: number; toIdx: number } {
  let best = 0, bestFrom = 0, bestTo = 0;
  let run = 0, runStart = 0;
  for (let i = 0; i < rates.length; i++) {
    if (rates[i]! < 0) {
      if (run === 0) runStart = i;
      run++;
      if (run > best) { best = run; bestFrom = runStart; bestTo = i; }
    } else {
      run = 0;
    }
  }
  return { length: best, fromIdx: bestFrom, toIdx: bestTo };
}

function isoH(ts: number): string {
  return new Date(ts).toISOString().slice(0, 13) + "Z";
}

function pf(v: number, w = 9): string {
  return ((v >= 0 ? "+" : "") + v.toFixed(2)).padStart(w);
}

function pp(v: number, w = 9): string {
  return ((v >= 0 ? "+" : "") + v.toFixed(2) + "%").padStart(w);
}

// Annualise against total capital using an observed-bucket denominator
// (changes 3+5). bucketHours lets the same helper serve both the 1h
// funding series and the 4h basis series without misreading a bar count as
// an hour count.
function annualise(grossSum: number, observedBuckets: number, bucketHours = 1): number {
  if (observedBuckets === 0) return 0;
  const avgBucketRate = grossSum / observedBuckets;
  const bucketsPerYear = (365 * 24) / bucketHours;
  return avgBucketRate * bucketsPerYear * (NOTIONAL / TOTAL_CAPITAL) * 100;
}

// Slice rows to the most recent N calendar months from the last row's timestamp.
function trailingSlice(
  rows: Array<{ hour_ts: number; rate: number }>,
  months: number,
): Array<{ hour_ts: number; rate: number }> {
  if (rows.length === 0) return [];
  const latestTs = rows[rows.length - 1]!.hour_ts;
  const cutoff   = latestTs - months * 30.4375 * 24 * HOUR_MS; // 365.25/12 days per month
  return rows.filter(r => r.hour_ts >= cutoff);
}

// Count missing hours: gaps > 1 hour in the hour_ts sequence.
function missingHours(ts: number[]): number {
  let missing = 0;
  for (let i = 1; i < ts.length; i++) {
    const gapHours = Math.round((ts[i]! - ts[i - 1]!) / HOUR_MS);
    if (gapHours > 1) missing += gapHours - 1;
  }
  return missing;
}

// Count gap events (runs of missing hours count as one gap).
function gapCount(ts: number[]): number {
  let gaps = 0;
  for (let i = 1; i < ts.length; i++) {
    if (ts[i]! - ts[i - 1]! > HOUR_MS * 1.5) gaps++;
  }
  return gaps;
}

// ── Basis (changes 1–2) ───────────────────────────────────────────────────────

interface CandleClose { open_time: number; close: number; }
interface BasisBar { open_time: number; basisPct: number; }

function loadCloses(symbol: string, market: string, interval: string): Map<number, number> {
  const rows = db.prepare(`
    SELECT open_time, close FROM candles
    WHERE symbol = ? AND market = ? AND interval = ?
    ORDER BY open_time ASC
  `).all(symbol, market, interval) as CandleClose[];
  return new Map(rows.map(r => [r.open_time, r.close]));
}

/**
 * Re-validates a spot leg against its own perp at read time — defense in
 * depth against stale/placeholder candles reaching the analysis even if
 * they slipped past scripts/backfill-candles.ts's own filter (e.g. rows
 * written by an older backfill run). Prints what it drops; never silent.
 * Returns a spotPx map with any flagged bars removed.
 */
function reportAndFilterExclusions(
  label: string,
  spotPx: Map<number, number>,
  perpPx: Map<number, number>,
): Map<number, number> {
  const excluded = findSanityExclusions(spotPx, perpPx);
  if (excluded.length === 0) return spotPx;

  const from = isoH(excluded[0]!.open_time);
  const to   = isoH(excluded[excluded.length - 1]!.open_time);
  console.log(`  EXCLUDED ${excluded.length} ${label} bar(s), ${from} → ${to}: basis exceeded ${SPOT_SANITY_MAX_BPS}bps (stale/placeholder tick, not a real trade).`);
  for (const ex of excluded.slice(0, 3)) {
    console.log(`    ${isoH(ex.open_time)}  spot=${ex.spotClose}  perp=${ex.refClose}  deviation=${ex.deviationBps.toFixed(0)}bps`);
  }
  if (excluded.length > 3) console.log(`    ... and ${excluded.length - 3} more`);

  const excludedTimes = new Set(excluded.map(e => e.open_time));
  const filtered = new Map<number, number>();
  for (const [t, px] of spotPx) if (!excludedTimes.has(t)) filtered.set(t, px);
  return filtered;
}

/** Aligns perp+spot closes by open_time. A bucket missing either side is excluded, never zero-filled. */
function alignBasis(perpPx: Map<number, number>, spotPx: Map<number, number>): BasisBar[] {
  const out: BasisBar[] = [];
  for (const [t, perp] of perpPx) {
    const spot = spotPx.get(t);
    if (spot === undefined || spot === 0) continue;
    out.push({ open_time: t, basisPct: (perp - spot) / spot });
  }
  out.sort((a, b) => a.open_time - b.open_time);
  return out;
}

function basisPnlOverWindow(bars: BasisBar[]): { entry: BasisBar; exit: BasisBar; pnl: number } | null {
  if (bars.length < 2) return null;
  const entry = bars[0]!, exit = bars[bars.length - 1]!;
  return { entry, exit, pnl: (entry.basisPct - exit.basisPct) * NOTIONAL };
}

/**
 * Aggregates hourly funding into bucketMs-wide buckets aligned to
 * bucketStarts. A bucket is included only if ALL of its constituent hours
 * have a settled_funding row — a partial bucket is dropped whole, never
 * summed with its missing hours treated as zero.
 */
function aggregateFunding(
  rows: Array<{ hour_ts: number; rate: number }>,
  bucketStarts: number[],
  bucketMs: number,
): Map<number, number> {
  const rateByHour = new Map(rows.map(r => [r.hour_ts, r.rate]));
  const hoursPerBucket = bucketMs / HOUR_MS;
  const out = new Map<number, number>();
  for (const start of bucketStarts) {
    let sum = 0, complete = true;
    for (let h = 0; h < hoursPerBucket; h++) {
      const rate = rateByHour.get(start + h * HOUR_MS);
      if (rate === undefined) { complete = false; break; }
      sum += rate;
    }
    if (complete) out.set(start, sum);
  }
  return out;
}

function printBasisSection(symbol: string, rows: Array<{ hour_ts: number; rate: number }>): void {
  console.log(`  ── Basis (HL perp vs HL spot leg — read from candles table) ─────────`);

  const perp4h = loadCloses(symbol, "perp", "4h");
  let   spot4h = loadCloses(symbol, "spot", "4h");
  if (perp4h.size === 0 || spot4h.size === 0) {
    console.log(`  No 4h candle data for ${symbol} in the candles table.`);
    console.log(`  Run scripts/backfill-candles.ts first.`);
    console.log(``);
    return;
  }

  spot4h = reportAndFilterExclusions("4h", spot4h, perp4h);

  const basis4h  = alignBasis(perp4h, spot4h);
  const result4h = basisPnlOverWindow(basis4h);
  const coveragePct = (basis4h.length / perp4h.size * 100).toFixed(1);
  console.log(`  4h coverage: ${basis4h.length.toLocaleString()}/${perp4h.size.toLocaleString()} perp bars have a matching spot close (${coveragePct}%)`);
  if (!result4h) {
    console.log(`  Insufficient aligned 4h coverage (${basis4h.length} bars) — skipped.`);
    console.log(``);
    return;
  }

  console.log(`  4h analysis window: ${isoH(result4h.entry.open_time)} → ${isoH(result4h.exit.open_time)}  (${basis4h.length.toLocaleString()} bars)`);
  console.log(`  Entry basis: ${(result4h.entry.basisPct * 1e4).toFixed(1)}bps   Exit basis: ${(result4h.exit.basisPct * 1e4).toFixed(1)}bps`);
  console.log(`  Basis P&L (entry→exit, full 4h-covered window):  ${pf(result4h.pnl)}`);

  // Mark-to-market through the hold (change 2): 4h-aggregated funding + 4h basis delta.
  const funding4h = aggregateFunding(rows, basis4h.map(b => b.open_time), INTERVAL_MS["4h"]!);
  const combined: number[] = [];
  const combinedTs: number[] = [];
  for (let i = 0; i < basis4h.length; i++) {
    const bar  = basis4h[i]!;
    const fund = funding4h.get(bar.open_time);
    if (fund === undefined) continue; // partial/missing bucket — excluded, not zero-filled
    const basisDelta = i === 0 ? 0 : (basis4h[i - 1]!.basisPct - bar.basisPct);
    combined.push(fund + basisDelta);
    combinedTs.push(bar.open_time);
  }

  if (combined.length > 0) {
    const combinedSum = combined.reduce((s, r) => s + r, 0);
    const annuCombined = annualise(combinedSum, combined.length, 4);
    console.log(`  Total P&L (funding + basis, mark-to-market, ${combined.length.toLocaleString()} complete 4h buckets): ${pf(combinedSum * NOTIONAL)}   annualised ${pp(annuCombined)}`);

    const window30d = Math.round(30 * 24 / 4);
    const window90d = Math.round(90 * 24 / 4);
    const cw30 = rollingWorst(combined, window30d);
    const cw90 = rollingWorst(combined, window90d);
    console.log(`  Worst 30-day window (mark-to-market, incl. basis): ${pf(cw30.worst)}`);
    if (combinedTs[cw30.fromIdx] !== undefined) console.log(`    ${isoH(combinedTs[cw30.fromIdx]!)} → ${isoH(combinedTs[cw30.toIdx]!)}`);
    console.log(`  Worst 90-day window (mark-to-market, incl. basis): ${pf(cw90.worst)}`);
    if (combinedTs[cw90.fromIdx] !== undefined) console.log(`    ${isoH(combinedTs[cw90.fromIdx]!)} → ${isoH(combinedTs[cw90.toIdx]!)}`);
  } else {
    console.log(`  No complete 4h funding+basis buckets — mark-to-market skipped.`);
  }
  console.log(``);

  // ── Validation: does 4h sampling agree with 1h, over 1h's own coverage window? ──
  const perp1h = loadCloses(symbol, "perp", "1h");
  let   spot1h = loadCloses(symbol, "spot", "1h");
  if (perp1h.size === 0 || spot1h.size === 0) {
    console.log(`  (No 1h candle data — skipping 4h-vs-1h validation.)`);
    console.log(``);
    return;
  }

  spot1h = reportAndFilterExclusions("1h", spot1h, perp1h);

  const basis1h  = alignBasis(perp1h, spot1h);
  const result1h = basisPnlOverWindow(basis1h);
  const coverage1hPct = (basis1h.length / perp1h.size * 100).toFixed(1);
  console.log(`  1h coverage: ${basis1h.length.toLocaleString()}/${perp1h.size.toLocaleString()} perp bars have a matching spot close (${coverage1hPct}%)`);
  if (!result1h) {
    console.log(`  (Insufficient 1h coverage (${basis1h.length} bars) — skipping validation.)`);
    console.log(``);
    return;
  }

  // Restrict the 4h series to the exact window 1h covers, for a fair comparison.
  const window4hSame  = basis4h.filter(b => b.open_time >= result1h.entry.open_time && b.open_time <= result1h.exit.open_time);
  const result4hSame   = basisPnlOverWindow(window4hSame);

  console.log(`  ── Validation: 4h sampling vs 1h, over 1h's coverage window ──────────`);
  console.log(`  Window: ${isoH(result1h.entry.open_time)} → ${isoH(result1h.exit.open_time)}`);
  if (result4hSame) {
    const diffBps = (result4hSame.pnl - result1h.pnl) / NOTIONAL * 1e4;
    console.log(`  Basis P&L at 4h (same window):  ${pf(result4hSame.pnl)}  (${window4hSame.length} bars)`);
    console.log(`  Basis P&L at 1h (same window):  ${pf(result1h.pnl)}  (${basis1h.length} bars)`);
    console.log(`  Difference: ${diffBps >= 0 ? "+" : ""}${diffBps.toFixed(2)}bps of notional`);
  } else {
    console.log(`  Not enough 4h bars inside the 1h window to compare.`);
  }
  console.log(``);
}

// ── Histogram ─────────────────────────────────────────────────────────────────

const MASS_POINT   = 1.25e-5;   // HL structural interest component
const MASS_EPSILON = 1e-10;     // floating-point equality band

function printHistogram(rates: number[]): void {
  const n = rates.length;
  if (n === 0) return;

  const atMass   = rates.filter(r => Math.abs(r - MASS_POINT) < MASS_EPSILON).length;
  const below    = rates.filter(r => r < MASS_POINT - MASS_EPSILON).length;
  const above    = rates.filter(r => r > MASS_POINT + MASS_EPSILON).length;
  const avgBelow = below > 0
    ? rates.filter(r => r < MASS_POINT - MASS_EPSILON).reduce((s, r) => s + r, 0) / below
    : 0;
  const avgAbove = above > 0
    ? rates.filter(r => r > MASS_POINT + MASS_EPSILON).reduce((s, r) => s + r, 0) / above
    : 0;

  console.log(`  Mass-point analysis  (1.25e-5 = HL structural interest component):`);
  console.log(`  Below 1.25e-5:  ${below.toString().padStart(6)} hrs (${(below/n*100).toFixed(1).padStart(5)}%)  avg ${(avgBelow*1e5).toFixed(3)}e-5`);
  console.log(`  At    1.25e-5:  ${atMass.toString().padStart(6)} hrs (${(atMass/n*100).toFixed(1).padStart(5)}%)  ← structural floor`);
  console.log(`  Above 1.25e-5:  ${above.toString().padStart(6)} hrs (${(above/n*100).toFixed(1).padStart(5)}%)  avg ${(avgAbove*1e5).toFixed(3)}e-5`);
  console.log(``);

  // Histogram: bins of width 0.25e-5 from -3e-5 to +10e-5; outliers go into end buckets
  const BIN_WIDTH = 0.25e-5;
  const BIN_MIN   = -3e-5;
  const BIN_MAX   =  10e-5;
  const NUM_BINS  = Math.round((BIN_MAX - BIN_MIN) / BIN_WIDTH);
  const counts    = new Array<number>(NUM_BINS + 2).fill(0); // +2: underflow, overflow

  for (const r of rates) {
    if (r < BIN_MIN) {
      counts[0]!++;
    } else if (r >= BIN_MAX) {
      counts[counts.length - 1]!++;
    } else {
      const idx = Math.floor((r - BIN_MIN) / BIN_WIDTH);
      counts[idx + 1]!++;
    }
  }

  const maxCount = Math.max(...counts);
  const barScale = maxCount > 0 ? 30 / maxCount : 1;

  console.log(`  Hourly funding rate distribution  (bin width 0.25e-5):`);
  console.log(`  ${"Rate (×1e-5)".padEnd(18)}  ${"Count".padStart(6)}  ${"  %".padStart(5)}  Bar`);
  console.log(`  ${"─".repeat(18)}  ${"─".repeat(6)}  ${"─".repeat(5)}  ${"─".repeat(32)}`);

  // Underflow
  if (counts[0]! > 0) {
    const bar = "▓".repeat(Math.max(1, Math.round(counts[0]! * barScale)));
    console.log(`  ${"< −3.00".padEnd(18)}  ${counts[0]!.toString().padStart(6)}  ${(counts[0]!/n*100).toFixed(1).padStart(4)}%  ${bar}`);
  }
  // Bin index that owns the exact mass-point value (integer arithmetic, no fp drift)
  const massBinIdx = Math.floor((MASS_POINT - BIN_MIN) / BIN_WIDTH);

  for (let b = 0; b < NUM_BINS; b++) {
    const c = counts[b + 1]!;
    if (c === 0) continue;
    const lo  = BIN_MIN + b * BIN_WIDTH;
    const hi  = lo + BIN_WIDTH;
    const loS = (lo * 1e5).toFixed(2);
    const hiS = (hi * 1e5).toFixed(2);
    const bar = "▓".repeat(Math.max(1, Math.round(c * barScale)));
    const marker = b === massBinIdx ? " ← mass point" : "";
    console.log(`  ${(`${loS}–${hiS}`).padEnd(18)}  ${c.toString().padStart(6)}  ${(c/n*100).toFixed(1).padStart(4)}%  ${bar}${marker}`);
  }
  // Overflow
  if (counts[counts.length - 1]! > 0) {
    const c = counts[counts.length - 1]!;
    const bar = "▓".repeat(Math.max(1, Math.round(c * barScale)));
    console.log(`  ${"≥ 10.00".padEnd(18)}  ${c.toString().padStart(6)}  ${(c/n*100).toFixed(1).padStart(4)}%  ${bar}`);
  }
}

// ── Core analysis ─────────────────────────────────────────────────────────────

function analyse(rows: Array<{ hour_ts: number; rate: number }>, coin: string): void {
  if (rows.length < 100) {
    console.log(`  Insufficient data (${rows.length} rows). Run refresh-settled-funding.ts first.`);
    return;
  }

  const rates     = rows.map(r => r.rate);
  const ts        = rows.map(r => r.hour_ts);
  const roundTrip = 4 * TAKER_FEE * NOTIONAL;   // $2.00 on $1k notional

  // ── Capital / data-quality header ─────────────────────────────────────
  const calendarDays = (ts[ts.length - 1]! - ts[0]!) / (HOUR_MS * 24);
  const missing      = missingHours(ts);
  const gaps         = gapCount(ts);

  console.log(`  Rows:          ${rows.length.toLocaleString()}  (observed hours)`);
  console.log(`  Calendar span: ${isoH(ts[0]!)} → ${isoH(ts[ts.length - 1]!)}  (${calendarDays.toFixed(0)}d)`);
  if (missing > 0) {
    console.log(`  Missing hours: ${missing.toLocaleString()} across ${gaps} gap(s) — excluded from denominator`);
  }
  console.log(`  Capital:       $${SPOT_CAPITAL.toLocaleString()} spot + $${PERP_MARGIN.toLocaleString()} perp margin (${LEVERAGE}× lev) = $${TOTAL_CAPITAL.toLocaleString()} total`);
  console.log(`  Notional/side: $${NOTIONAL.toLocaleString()}`);
  console.log(`  Avg rate/hr:   ${(rates.reduce((s, r) => s + r, 0) / rates.length * 1e5).toFixed(3)}e-5`);
  console.log(`  Positive hrs:  ${rates.filter(r => r > 0).length} / ${rates.length} (${(rates.filter(r => r > 0).length / rates.length * 100).toFixed(1)}%)`);
  console.log(``);

  // ── Full-period stats ──────────────────────────────────────────────────
  const grossSum  = rates.reduce((s, r) => s + r, 0);
  const grossPnl  = grossSum * NOTIONAL;
  const netPnl    = grossPnl - roundTrip;
  const annuGross = annualise(grossSum, rates.length);

  // ── Trailing windows (change 4) ────────────────────────────────────────
  function trailingAnnu(months: number): string {
    const slice = trailingSlice(rows, months);
    if (slice.length < 24) return "  n/a (insufficient data)";
    const sg = slice.map(r => r.rate).reduce((s, r) => s + r, 0);
    const a  = annualise(sg, slice.length);
    return pp(a) + `  (${slice.length.toLocaleString()} hrs)`;
  }

  console.log(`  ┌──────────────────────────────────────────────────────────┐`);
  console.log(`  │  Gross P&L (funding only)        ${pf(grossPnl, 9)}              │`);
  console.log(`  │  Fees (round-trip, 4×5bps)       ${pf(-roundTrip, 9)}              │`);
  console.log(`  │  Net P&L                         ${pf(netPnl, 9)}              │`);
  console.log(`  │                                                          │`);
  console.log(`  │  Annualised gross  — full window ${pp(annuGross)}  ← dominated by launch era`);
  console.log(`  │  Annualised gross  — trailing 24m${trailingAnnu(24)}`);
  console.log(`  │  Annualised gross  — trailing 12m${trailingAnnu(12)}`);
  console.log(`  │  Annualised gross  — trailing  6m${trailingAnnu(6)}`);
  console.log(`  │  (all vs $${TOTAL_CAPITAL.toLocaleString()} total capital — funding income only, basis excluded)`);
  console.log(`  └──────────────────────────────────────────────────────────┘`);
  console.log(``);

  // ── Monthly gross returns ──────────────────────────────────────────────
  const monthMap = new Map<string, number>();
  for (let i = 0; i < rows.length; i++) {
    const m = new Date(ts[i]!).toISOString().slice(0, 7);
    monthMap.set(m, (monthMap.get(m) ?? 0) + rates[i]!);
  }
  const months = Array.from(monthMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([month, sumRate]) => ({ month, pnl: sumRate * NOTIONAL }));

  const maxBar = Math.max(...months.map(m => Math.abs(m.pnl)));
  const barScale = maxBar > 0 ? 20 / maxBar : 1;
  console.log(`  Monthly gross P&L ($${NOTIONAL}/side — funding only):`);
  console.log(`  ${"Month".padEnd(8)}  ${"P&L ($)".padStart(9)}  Distribution`);
  console.log(`  ${"─".repeat(8)}  ${"─".repeat(9)}  ${"─".repeat(22)}`);
  for (const { month, pnl } of months) {
    const len = Math.max(1, Math.round(Math.abs(pnl) * barScale));
    const bar = pnl >= 0
      ? "▓".repeat(Math.min(len, 22))
      : "░".repeat(Math.min(len, 22));
    console.log(`  ${month}  ${pf(pnl)}  ${bar}`);
  }
  console.log(``);

  // ── Rolling worst windows ──────────────────────────────────────────────
  const worst30 = rollingWorst(rates, 30 * 24);
  const worst90 = rollingWorst(rates, 90 * 24);
  const negRun  = longestNegRun(rates);

  console.log(`  Worst 30-day window (funding only — basis moves excluded):`);
  console.log(`    ${pf(worst30.worst)}`);
  if (ts[worst30.fromIdx]) {
    console.log(`    ${isoH(ts[worst30.fromIdx]!)} → ${isoH(ts[worst30.toIdx]!)}`);
  }
  console.log(`  Worst 90-day window:`);
  console.log(`    ${pf(worst90.worst)}`);
  if (ts[worst90.fromIdx]) {
    console.log(`    ${isoH(ts[worst90.fromIdx]!)} → ${isoH(ts[worst90.toIdx]!)}`);
  }
  console.log(``);

  if (negRun.length > 0) {
    console.log(`  Longest negative-funding run:  ${negRun.length}h (${(negRun.length / 24).toFixed(1)}d)`);
    if (ts[negRun.fromIdx]) {
      console.log(`    ${isoH(ts[negRun.fromIdx]!)} → ${isoH(ts[negRun.toIdx]!)}`);
    }
  } else {
    console.log(`  Longest negative-funding run:  none — all hours positive`);
  }
  console.log(``);

  // ── Second half ────────────────────────────────────────────────────────
  const halfIdx = Math.floor(rows.length / 2);
  const h2Rows  = rows.slice(halfIdx);
  const h2Rates = h2Rows.map(r => r.rate);
  const h2Ts    = h2Rows.map(r => r.hour_ts);
  const h2Gross = h2Rates.reduce((s, r) => s + r, 0) * NOTIONAL;
  const h2Net   = h2Gross - roundTrip;
  const h2Annu  = annualise(h2Rates.reduce((s, r) => s + r, 0), h2Rates.length);
  const h2Neg   = longestNegRun(h2Rates);
  const h2W30   = rollingWorst(h2Rates, 30 * 24);
  const h2W90   = rollingWorst(h2Rates, 90 * 24);

  console.log(`  ── Second half ───────────────────────────────────────────────────`);
  console.log(`  Window:       ${isoH(h2Ts[0]!)} → ${isoH(h2Ts[h2Ts.length - 1]!)}  (${h2Rows.length.toLocaleString()} hrs)`);
  console.log(`  Gross P&L:    ${pf(h2Gross)}`);
  console.log(`  Net P&L:      ${pf(h2Net)}   (re-charges round-trip at h2 entry)`);
  console.log(`  Annualised:   ${pp(h2Annu)}  (gross, vs total capital)`);
  console.log(`  Worst 30d:    ${pf(h2W30.worst)}`);
  console.log(`  Worst 90d:    ${pf(h2W90.worst)}`);
  if (h2Neg.length > 0) {
    console.log(`  Longest neg-funding run: ${h2Neg.length}h (${(h2Neg.length / 24).toFixed(1)}d)`);
    if (h2Ts[h2Neg.fromIdx]) {
      console.log(`    ${isoH(h2Ts[h2Neg.fromIdx]!)} → ${isoH(h2Ts[h2Neg.toIdx]!)}`);
    }
  } else {
    console.log(`  Longest neg-funding run: none`);
  }
  console.log(``);

  // ── Basis (changes 1–2) ────────────────────────────────────────────────
  printBasisSection(coin, rows);

  // ── Histogram (change 6) ───────────────────────────────────────────────
  printHistogram(rates);
}

// ── Main ──────────────────────────────────────────────────────────────────────

for (const coin of COINS) {
  console.log(`\n${"═".repeat(70)}`);
  console.log(`  Perp-vs-spot carry — HL ${coin}  ($${NOTIONAL} notional, ${LEVERAGE}× perp leverage)`);
  console.log("═".repeat(70));

  const rows = db.prepare(`
    SELECT hour_ts, rate
    FROM settled_funding
    WHERE venue = 'hyperliquid' AND coin = ?
    ORDER BY hour_ts ASC
  `).all(coin) as Array<{ hour_ts: number; rate: number }>;

  analyse(rows, coin);
}

console.log(`\n${"═".repeat(70)}`);
console.log("Done.");
db.close();
