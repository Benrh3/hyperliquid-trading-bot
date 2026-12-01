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
// Basis P&L (changes 1–2): HL perp vs HL spot, fetched live via
//   candleSnapshot() at run time — not persisted, not read from the local
//   DB.  HYPE only: BTC has no verified canonical spot tokenId in
//   CANONICAL_SPOT_TOKEN_IDS (src/market/poller.ts), and HL spot listings
//   are permissionless, so this script refuses to guess a BTC spot pair by
//   display name rather than silently substituting one. The funding-only
//   sections (monthly P&L, worst-window, histogram) are unchanged by this;
//   the Basis section adds entry→exit basis P&L (change 1) and a
//   basis-inclusive mark-to-market worst-window figure (change 2) alongside
//   them, for coins where a verified spot pair exists.
//
// Usage:
//   npx tsx scripts/perp-spot-carry.ts
//   DB_PATH=/path/to/bot.db npx tsx scripts/perp-spot-carry.ts

import Database from "better-sqlite3";
import { resolve } from "path";
import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { resolveSpotPair } from "../src/market/poller.js";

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
  windowHours: number,
): { worst: number; fromIdx: number; toIdx: number } {
  if (rates.length === 0) return { worst: 0, fromIdx: 0, toIdx: 0 };
  const W = Math.min(windowHours, rates.length);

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

// Annualise against total capital using observed-hour denominator (change 3+5).
// grossSum: sum of hourly rates over the slice
// observedHours: number of rows in the slice (not calendar hours)
// Returns annualised gross funding yield as % of total capital.
function annualise(grossSum: number, observedHours: number): number {
  if (observedHours === 0) return 0;
  const avgHourlyRate = grossSum / observedHours;
  return avgHourlyRate * (365 * 24) * (NOTIONAL / TOTAL_CAPITAL) * 100;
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

const CANDLE_CAP = 5_000; // HL candleSnapshot record cap per request

interface BasisPoint { hour_ts: number; perp: number; spot: number; basisPct: number; }

/** Paginate candleSnapshot backwards from endTime down to startTime. Keyed by candle open-time (= hour_ts convention). */
async function fetchHourlyCandles(
  info: InfoClient,
  coin: string,
  startTime: number,
  endTime: number,
): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  let cursor = endTime;

  while (true) {
    const res = await info.candleSnapshot({
      coin, interval: "1h" as any, startTime, endTime: cursor,
    }) as Array<{ t: number; c: string }>;
    if (!res || res.length === 0) break;

    res.sort((a, b) => a.t - b.t);
    for (const c of res) out.set(c.t, Number(c.c));

    const earliest = res[0]!.t;
    if (earliest <= startTime || res.length < CANDLE_CAP) break;
    cursor = earliest - 1;
  }
  return out;
}

function buildBasisSeries(
  rows: Array<{ hour_ts: number }>,
  perpPx: Map<number, number>,
  spotPx: Map<number, number>,
): BasisPoint[] {
  const out: BasisPoint[] = [];
  for (const r of rows) {
    const perp = perpPx.get(r.hour_ts);
    const spot = spotPx.get(r.hour_ts);
    if (perp === undefined || spot === undefined || spot === 0) continue;
    out.push({ hour_ts: r.hour_ts, perp, spot, basisPct: (perp - spot) / spot });
  }
  return out;
}

/**
 * Resolves coin's HL spot pair via the same verified-tokenId logic the
 * poller uses (resolveSpotPair), then fetches perp + spot hourly candles
 * and aligns them to `rows` by hour_ts. Returns null — with a loud
 * explanation, never a silent skip — when no verified spot pair exists.
 */
async function fetchBasisSeries(
  info: InfoClient,
  spotMeta: Parameters<typeof resolveSpotPair>[1],
  spotCtxs: Parameters<typeof resolveSpotPair>[2],
  coin: string,
  rows: Array<{ hour_ts: number; rate: number }>,
): Promise<BasisPoint[] | null> {
  const { ctx } = resolveSpotPair(coin, spotMeta, spotCtxs);
  if (!ctx) {
    console.log(`  ⚠ BASIS SKIPPED for ${coin}: no verified canonical HL spot pair.`);
    console.log(`    CANONICAL_SPOT_TOKEN_IDS (src/market/poller.ts) has no entry for ${coin}.`);
    console.log(`    HL spot listings are permissionless — resolving a pair by display name`);
    console.log(`    risks picking an imposter token, so this script refuses to guess.`);
    console.log(`    Add a verified tokenId there (see tokenDetails) before extending basis to ${coin}.`);
    console.log(``);
    return null;
  }
  if (rows.length === 0) return null;

  const startTime = rows[0]!.hour_ts;
  const endTime    = rows[rows.length - 1]!.hour_ts + HOUR_MS;
  console.log(`  Fetching HL candles for basis — perp ${coin}, spot ${ctx.coin}...`);

  const [perpPx, spotPx] = await Promise.all([
    fetchHourlyCandles(info, coin, startTime, endTime),
    fetchHourlyCandles(info, ctx.coin, startTime, endTime),
  ]);

  const series = buildBasisSeries(rows, perpPx, spotPx);
  const pct = rows.length > 0 ? (series.length / rows.length * 100).toFixed(1) : "0.0";
  console.log(`  Basis coverage: ${series.length}/${rows.length} hours (${pct}%)`);
  console.log(``);
  return series;
}

function printBasisSection(series: BasisPoint[], rows: Array<{ hour_ts: number; rate: number }>): void {
  if (series.length < 2) {
    console.log(`  ── Basis (HL perp vs HL spot) ──────────────────────────────────────`);
    console.log(`  Insufficient aligned candle coverage (${series.length} hours) — skipped.`);
    console.log(``);
    return;
  }

  const entry = series[0]!;
  const exit  = series[series.length - 1]!;
  const basisPnlFull = (entry.basisPct - exit.basisPct) * NOTIONAL;

  console.log(`  ── Basis (HL perp vs HL spot) ──────────────────────────────────────`);
  console.log(`  Entry: ${isoH(entry.hour_ts)}  perp ${entry.perp.toFixed(4)}  spot ${entry.spot.toFixed(4)}  basis ${(entry.basisPct * 1e4).toFixed(1)}bps`);
  console.log(`  Exit:  ${isoH(exit.hour_ts)}  perp ${exit.perp.toFixed(4)}  spot ${exit.spot.toFixed(4)}  basis ${(exit.basisPct * 1e4).toFixed(1)}bps`);
  console.log(`  Basis P&L (entry→exit, full window):          ${pf(basisPnlFull)}`);

  // Mark-to-market through the hold (change 2): hour-over-hour basis delta
  // added to funding, so worst-window reflects unrealized basis swings too.
  const rateByTs = new Map(rows.map(r => [r.hour_ts, r.rate]));
  const combined: number[] = [];
  const combinedTs: number[] = [];
  for (let i = 0; i < series.length; i++) {
    const rate = rateByTs.get(series[i]!.hour_ts) ?? 0;
    const basisDelta = i === 0 ? 0 : (series[i - 1]!.basisPct - series[i]!.basisPct);
    combined.push(rate + basisDelta);
    combinedTs.push(series[i]!.hour_ts);
  }

  const combinedSum = combined.reduce((s, r) => s + r, 0);
  const combinedPnl = combinedSum * NOTIONAL;
  const annuCombined = annualise(combinedSum, combined.length);
  console.log(`  Total P&L (funding + basis, full window):     ${pf(combinedPnl)}   annualised ${pp(annuCombined)}`);

  const cw30 = rollingWorst(combined, 30 * 24);
  const cw90 = rollingWorst(combined, 90 * 24);
  console.log(`  Worst 30-day window (mark-to-market, incl. basis): ${pf(cw30.worst)}`);
  if (combinedTs[cw30.fromIdx]) console.log(`    ${isoH(combinedTs[cw30.fromIdx]!)} → ${isoH(combinedTs[cw30.toIdx]!)}`);
  console.log(`  Worst 90-day window (mark-to-market, incl. basis): ${pf(cw90.worst)}`);
  if (combinedTs[cw90.fromIdx]) console.log(`    ${isoH(combinedTs[cw90.fromIdx]!)} → ${isoH(combinedTs[cw90.toIdx]!)}`);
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

function analyse(
  rows: Array<{ hour_ts: number; rate: number }>,
  coin: string,
  basisSeries: BasisPoint[] | null,
): void {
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
  const annuNet   = annualise(grossSum - roundTrip / NOTIONAL, rates.length);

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
  if (basisSeries) printBasisSection(basisSeries, rows);

  // ── Histogram (change 6) ───────────────────────────────────────────────
  printHistogram(rates);
}

// ── Main ──────────────────────────────────────────────────────────────────────

const info = new InfoClient({ transport: new HttpTransport({ isTestnet: false }) });
const [spotMeta, spotCtxs] = await info.spotMetaAndAssetCtxs();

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

  const basisSeries = await fetchBasisSeries(info, spotMeta, spotCtxs, coin, rows);
  analyse(rows, coin, basisSeries);
}

console.log(`\n${"═".repeat(70)}`);
console.log("Done.");
db.close();
