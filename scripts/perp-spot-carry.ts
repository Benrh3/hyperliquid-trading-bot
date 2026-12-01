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
// Usage:
//   npx tsx scripts/perp-spot-carry.ts
//   DB_PATH=/path/to/bot.db npx tsx scripts/perp-spot-carry.ts

import Database from "better-sqlite3";
import { resolve } from "path";

const DB_PATH    = process.env["DB_PATH"] ?? resolve(process.cwd(), "data/bot.db");
const NOTIONAL   = 1_000;        // $1,000 per side
const TAKER_FEE  = 0.0005;       // 5bps taker
const HOUR_MS    = 3_600_000;
const COINS      = ["HYPE", "BTC"] as const;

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

// ── Core analysis ─────────────────────────────────────────────────────────────

function analyse(rows: Array<{ hour_ts: number; rate: number }>, coin: string): void {
  if (rows.length < 100) {
    console.log(`  Insufficient data (${rows.length} rows). Run refresh-settled-funding.ts first.`);
    return;
  }

  const rates     = rows.map(r => r.rate);
  const ts        = rows.map(r => r.hour_ts);
  const daysTotal = (ts[ts.length - 1]! - ts[0]!) / (HOUR_MS * 24);
  const roundTrip = 4 * TAKER_FEE * NOTIONAL;   // $2.00 on $1k notional

  // ── Full-period stats ──────────────────────────────────────────────────
  const grossSum  = rates.reduce((s, r) => s + r, 0);
  const grossPnl  = grossSum * NOTIONAL;
  const netPnl    = grossPnl - roundTrip;
  const annuRet   = (netPnl / NOTIONAL) / (daysTotal / 365) * 100;

  const posHours  = rates.filter(r => r > 0).length;
  const negHours  = rates.filter(r => r < 0).length;
  const avgRate   = grossSum / rates.length;

  // ── Monthly gross returns ──────────────────────────────────────────────
  const monthMap = new Map<string, number>();
  for (let i = 0; i < rows.length; i++) {
    const m = new Date(ts[i]!).toISOString().slice(0, 7);
    monthMap.set(m, (monthMap.get(m) ?? 0) + rates[i]!);
  }
  const months = Array.from(monthMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([month, sumRate]) => ({ month, pnl: sumRate * NOTIONAL }));

  // ── Rolling worst windows ──────────────────────────────────────────────
  const worst30 = rollingWorst(rates, 30 * 24);
  const worst90 = rollingWorst(rates, 90 * 24);

  // ── Longest negative-funding run ──────────────────────────────────────
  const negRun  = longestNegRun(rates);

  // ── Second half ────────────────────────────────────────────────────────
  const halfIdx  = Math.floor(rows.length / 2);
  const h2Rows   = rows.slice(halfIdx);
  const h2Rates  = h2Rows.map(r => r.rate);
  const h2Ts     = h2Rows.map(r => r.hour_ts);
  const h2Days   = (h2Ts[h2Ts.length - 1]! - h2Ts[0]!) / (HOUR_MS * 24);
  const h2Gross  = h2Rates.reduce((s, r) => s + r, 0) * NOTIONAL;
  const h2Net    = h2Gross - roundTrip;  // fees re-charged at second-half entry
  const h2Annu   = (h2Gross / NOTIONAL) / (h2Days / 365) * 100;
  const h2Neg    = longestNegRun(h2Rates);
  const h2W30    = rollingWorst(h2Rates, 30 * 24);
  const h2W90    = rollingWorst(h2Rates, 90 * 24);

  // ── Print ──────────────────────────────────────────────────────────────
  console.log(`  Rows:         ${rows.length.toLocaleString()}`);
  console.log(`  Window:       ${isoH(ts[0]!)} → ${isoH(ts[ts.length - 1]!)}  (${daysTotal.toFixed(0)}d)`);
  console.log(`  Notional:     $${NOTIONAL.toLocaleString()} per side`);
  console.log(`  Avg rate/hr:  ${(avgRate * 1e5).toFixed(3)}e-5`);
  console.log(`  Positive hrs: ${posHours} / ${rates.length} (${(posHours / rates.length * 100).toFixed(1)}%)`);
  console.log(``);

  console.log(`  ┌─────────────────────────────────────┐`);
  console.log(`  │  Gross P&L (funding only)  ${pf(grossPnl)} │`);
  console.log(`  │  Fees (round-trip, 4×5bps) ${pf(-roundTrip)} │`);
  console.log(`  │  Net P&L                   ${pf(netPnl)} │`);
  console.log(`  │  Annualised (net)           ${pp(annuRet)} │`);
  console.log(`  └─────────────────────────────────────┘`);
  console.log(``);

  // Monthly table
  const maxBar = Math.max(...months.map(m => Math.abs(m.pnl)));
  const barScale = maxBar > 0 ? 20 / maxBar : 1;
  console.log(`  Monthly gross P&L ($${NOTIONAL}/side):`);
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

  // Rolling worst
  console.log(`  Worst 30-day window:  ${pf(worst30.worst)}`);
  if (ts[worst30.fromIdx]) {
    console.log(`    ${isoH(ts[worst30.fromIdx]!)} → ${isoH(ts[worst30.toIdx]!)}`);
  }
  console.log(`  Worst 90-day window:  ${pf(worst90.worst)}`);
  if (ts[worst90.fromIdx]) {
    console.log(`    ${isoH(ts[worst90.fromIdx]!)} → ${isoH(ts[worst90.toIdx]!)}`);
  }
  console.log(``);

  // Negative run
  if (negRun.length > 0) {
    console.log(`  Longest negative-funding run:  ${negRun.length}h (${(negRun.length / 24).toFixed(1)}d)`);
    if (ts[negRun.fromIdx]) {
      console.log(`    ${isoH(ts[negRun.fromIdx]!)} → ${isoH(ts[negRun.toIdx]!)}`);
    }
  } else {
    console.log(`  Longest negative-funding run:  none — all hours positive`);
  }
  console.log(``);

  // Second half
  console.log(`  ── Second half ──────────────────────────────────────────`);
  console.log(`  Window:       ${isoH(h2Ts[0]!)} → ${isoH(h2Ts[h2Ts.length - 1]!)}  (${h2Days.toFixed(0)}d)`);
  console.log(`  Gross P&L:    ${pf(h2Gross)}`);
  console.log(`  Net P&L:      ${pf(h2Net)}   (re-charges round-trip at h2 entry)`);
  console.log(`  Annualised:   ${pp(h2Annu)}  (gross rate, fees sunk)`);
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
}

// ── Main ──────────────────────────────────────────────────────────────────────

for (const coin of COINS) {
  console.log(`\n${"═".repeat(62)}`);
  console.log(`  Perp-vs-spot carry — HL ${coin}  ($${NOTIONAL} notional)`);
  console.log("═".repeat(62));

  const rows = db.prepare(`
    SELECT hour_ts, rate
    FROM settled_funding
    WHERE venue = 'hyperliquid' AND coin = ?
    ORDER BY hour_ts ASC
  `).all(coin) as Array<{ hour_ts: number; rate: number }>;

  analyse(rows, coin);
}

console.log(`\n${"═".repeat(62)}`);
console.log("Done.");
db.close();
