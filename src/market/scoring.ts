// Scoring engine for market signals — Spearman IC, hit rate, bias, scorecard.
//
// market-spec.md §3: IC = Spearman rank correlation between signal value and
// forward return. Scored only when n ≥ MIN_N past the horizon. Bias = weighted
// vote of IC-proven signals per holding horizon.

import { loadManifest } from "./manifest.js";
import type { MarketStore } from "./store.js";
import { cellStatus, computeZCrit } from "./signalStatus.js";

export const SCORING_HORIZONS_H = [4, 24, 72, 168] as const;
export type HorizonH = (typeof SCORING_HORIZONS_H)[number];

/** Minimum paired samples for a cell to leave "warming" state and show IC/hit_rate. */
export const MIN_N = 8;

// ── Pure math helpers ─────────────────────────────────────────────────────────

/** Average-rank ties per Spearman standard. Input sorted ascending by caller. */
function rankValues(values: number[]): number[] {
  const indexed = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Array<number>(values.length);
  let i = 0;
  while (i < indexed.length) {
    let j = i;
    while (j < indexed.length && indexed[j].v === indexed[i].v) j++;
    const avgRank = (i + j + 1) / 2; // 1-based average
    for (let k = i; k < j; k++) ranks[indexed[k].i] = avgRank;
    i = j;
  }
  return ranks;
}

function pearson(xs: number[], ys: number[]): number {
  const n = xs.length;
  if (n < 2) return NaN;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let cov = 0, vx = 0, vy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx, dy = ys[i] - my;
    cov += dx * dy; vx += dx * dx; vy += dy * dy;
  }
  const denom = Math.sqrt(vx * vy);
  return denom === 0 ? 0 : cov / denom;
}

/**
 * Spearman rank correlation of paired (signal, return) values.
 * Returns NaN for fewer than 2 finite pairs.
 */
export function spearmanIC(pairs: ReadonlyArray<[number, number]>): number {
  const finite = pairs.filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
  if (finite.length < 2) return NaN;
  const xs = finite.map(([x]) => x);
  const ys = finite.map(([, y]) => y);
  return pearson(rankValues(xs), rankValues(ys));
}

function median(values: ReadonlyArray<number>): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

/**
 * The row set hitRate and baseRate both compute over, guaranteeing they're
 * directly comparable: finite, non-zero-return pairs, median-centered on
 * the signal value, with exact ties at the median excluded (ambiguous
 * direction — the same role the old x!==0 filter played before centering
 * existed).
 *
 * Centering on the sample median — not raw sign(x), and not a fixed 0 —
 * because a strictly-positive level quantity (e.g. total_staked_hype) has
 * sign(x) always +1, degenerating hitRate into the sample's own base rate
 * of positive returns regardless of the signal (found 2026-12: nine
 * unrelated signals shared a byte-identical hit_rate sequence for exactly
 * this reason). The median mirrors what spearmanIC already does — a
 * full-sample, rank-based statistic — so a level signal gets a meaningful
 * above/below-typical split instead of a baseline that never varies.
 * Measured regression check before adopting this universally: most
 * already-signed signals (book_imbalance, cvd_perp_*) shift by under a
 * percentage point, but perp_premium moves 2.7pp at 168h and
 * cvd_spot_24h moves up to 5.1pp — their medians are not actually zero
 * (persistent order-flow skew, CVD drift), so centering on the true
 * median is a real correction for them too, not just the level signals.
 */
function centeredPairs(pairs: ReadonlyArray<[number, number]>): Array<[number, number]> {
  const valid = pairs.filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y) && y !== 0);
  if (valid.length === 0) return [];
  const med = median(valid.map(([x]) => x));
  return valid.filter(([x]) => x !== med).map(([x, y]): [number, number] => [x - med, y]);
}

/** Hit rate: fraction of pairs where sign(signal − median) === sign(return). */
export function hitRate(pairs: ReadonlyArray<[number, number]>): number {
  const centered = centeredPairs(pairs);
  if (centered.length === 0) return NaN;
  const hits = centered.filter(([xc, y]) => Math.sign(xc) === Math.sign(y)).length;
  return hits / centered.length;
}

/**
 * The null hitRate should be read against: fraction of forward returns
 * that were positive, over the exact same row set hitRate used (see
 * centeredPairs). NOT 0.5 — HYPE's own realized drift over a given sample
 * can sit well away from an even split, so comparing a hit_rate to 50%
 * can read a signal backwards (e.g. 43.6% positive at 168h over a
 * down-drifting window: a signal scoring 0.50 there is beating chance,
 * not matching it).
 */
export function baseRate(pairs: ReadonlyArray<[number, number]>): number {
  const centered = centeredPairs(pairs);
  if (centered.length === 0) return NaN;
  const positives = centered.filter(([, y]) => y > 0).length;
  return positives / centered.length;
}

// ── Forward-return computation ────────────────────────────────────────────────

/**
 * Given the per-mark-px price time series (ascending by capturedAt), binary-
 * search for the first price at or after targetMs. Returns null if none exists
 * or if the candidate price is itself null.
 */
export function lookupForwardPrice(
  priceTimeSeries: ReadonlyArray<{ capturedAt: number; value: number | null }>,
  targetMs: number,
): number | null {
  let lo = 0, hi = priceTimeSeries.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (priceTimeSeries[mid].capturedAt < targetMs) lo = mid + 1;
    else hi = mid - 1;
  }
  if (lo >= priceTimeSeries.length) return null;
  return priceTimeSeries[lo].value ?? null;
}

/** Minimum ms between accepted entry points — one per hour prevents minute-cadence
 *  snapshots from inflating n and creating overlapping forward-return windows. */
const ENTRY_DECIMATION_MS = 3_600_000;

/**
 * Build (signal, forwardReturn) pairs for a single signal × horizon cell.
 * No-lookahead: excludes any snapshot where capturedAt + horizonMs > nowMs.
 * Entry-decimated: at most one pair per hour (signalSeries is ascending).
 */
export function buildPairs(
  signalSeries:  ReadonlyArray<{ capturedAt: number; value: number | null }>,
  priceSeries:   ReadonlyArray<{ capturedAt: number; value: number | null }>,
  horizonMs:     number,
  nowMs:         number,
): Array<[number, number]> {
  const pairs: Array<[number, number]> = [];
  let lastAcceptedTs = -Infinity;
  for (const { capturedAt, value } of signalSeries) {
    if (value === null || !Number.isFinite(value)) continue;
    if (capturedAt - lastAcceptedTs < ENTRY_DECIMATION_MS) continue;
    if (capturedAt + horizonMs > nowMs) continue;
    const currentPx = lookupForwardPrice(priceSeries, capturedAt);
    const futurePx  = lookupForwardPrice(priceSeries, capturedAt + horizonMs);
    if (currentPx === null || currentPx === 0 || futurePx === null) continue;
    const fwdReturn = (futurePx - currentPx) / currentPx;
    if (!Number.isFinite(fwdReturn)) continue;
    pairs.push([value, fwdReturn]);
    lastAcceptedTs = capturedAt;
  }
  return pairs;
}

// ── Scorecard ─────────────────────────────────────────────────────────────────

export interface ScoreCell {
  signal:    string;
  horizon_h: number;
  n:         number;
  ic:        number | null;
  hit_rate:  number | null;
  /** The null hit_rate should be read against — see baseRate(). Not 0.5. */
  base_rate: number | null;
}

/**
 * Compute the full scorecard (39 signalForScoring signals × 4 horizons = 156
 * cells) from the store's accumulated snapshot history.
 */
export function buildScorecard(
  store:    MarketStore,
  symbol:   string,
  nowMs:    number = Date.now(),
): ScoreCell[] {
  const manifest = loadManifest();
  const signals  = manifest.metrics.filter((m) => m.signalForScoring);

  const priceSeries = store.getMetricTimeSeries(symbol, "perp_mark_px");
  const cells: ScoreCell[] = [];

  for (const sig of signals) {
    const sigSeries = store.getMetricTimeSeries(symbol, sig.key);
    for (const h of SCORING_HORIZONS_H) {
      const horizonMs = h * 3_600_000;
      const pairs     = buildPairs(sigSeries, priceSeries, horizonMs, nowMs);
      const n         = pairs.length;
      if (n < MIN_N) {
        cells.push({ signal: sig.key, horizon_h: h, n, ic: null, hit_rate: null, base_rate: null });
      } else {
        const ic       = spearmanIC(pairs);
        const hr       = hitRate(pairs);
        const br       = baseRate(pairs);
        cells.push({
          signal:    sig.key,
          horizon_h: h,
          n,
          ic:        Number.isFinite(ic) ? ic : null,
          hit_rate:  Number.isFinite(hr) ? hr : null,
          base_rate: Number.isFinite(br) ? br : null,
        });
      }
    }
  }
  return cells;
}

// ── Bias aggregation ──────────────────────────────────────────────────────────

export interface BiasResult {
  horizon_h:  number;
  label:      "Bullish" | "Bearish" | "Neutral";
  score:      number;
  bullCount:  number;
  bearCount:  number;
  confidence: "HIGH" | "LOW";
}

export interface CategoryBias {
  category: string;
  label:    "Bullish" | "Bearish" | "Neutral";
  score:    number;
}

export interface BiasDriver {
  key:       string;
  label:     string;
  value:     number;
  direction: "bull" | "bear";
}

export interface BiasResponse {
  horizon_h:      number;
  label:          "Bullish" | "Bearish" | "Neutral";
  score:          number;
  bullCount:      number;
  bearCount:      number;
  confidence:     "HIGH" | "LOW";
  categoryBiases: CategoryBias[];
  /**
   * Individual signals driving the bias, classified by MEASURED sign
   * (sign(currentValue) × IC) rather than the manifest's declared dir — a
   * signal whose declared direction disagrees with what's actually measured
   * (e.g. cvd_perp_24h declared bullish but IC negative at this horizon)
   * must not show up on the wrong side. Only signals whose cell is
   * individually significant (same Bonferroni-corrected z-test as the
   * Signals scorecard, direction-agnostic here) are included — an
   * unproven signal is omitted rather than shown with a guessed sign.
   */
  drivers: BiasDriver[];
}

/** Minimum number of IC-scored signals required for HIGH confidence. */
const MIN_SCORED_FOR_HIGH_CONFIDENCE = 5;

/**
 * Mean |IC| across scored signals must exceed this before confidence flips to HIGH.
 * Prevents early-data noise from inflating confidence: with only days of history,
 * Spearman IC values cluster near zero by chance even if scoredCount is large.
 */
const IC_THRESHOLD_FOR_HIGH_CONFIDENCE = 0.10;

/**
 * Weighted bias vote for a given horizon. Weight = |IC| for scored cells,
 * 0 for warming. Direction = sign(current_value) × sign(IC) — handles
 * contrarian signals naturally (negative IC on a positive signal = bearish vote).
 */
export function computeBias(
  cells:         ReadonlyArray<ScoreCell>,
  currentValues: Record<string, number | null>,
  horizonH:      number,
  symbol:        string,
): BiasResponse {
  const manifest = loadManifest();
  const signals  = manifest.metrics.filter((m) => m.signalForScoring);
  const zCrit    = computeZCrit(cells);

  let rawSum     = 0;
  let totalWeight = 0;
  let bullCount  = 0;
  let bearCount  = 0;
  let scoredCount = 0;
  let sumAbsIC   = 0;

  // Per-category accumulators
  const catRaw    = new Map<string, number>();
  const catWeight = new Map<string, number>();
  const driverCandidates: Array<BiasDriver & { absIC: number }> = [];

  for (const sig of signals) {
    const cell = cells.find((c) => c.signal === sig.key && c.horizon_h === horizonH);
    if (!cell || cell.ic === null) continue; // warming — skip
    scoredCount++;
    sumAbsIC += Math.abs(cell.ic);

    const currentVal = currentValues[sig.key];
    if (currentVal === null || currentVal === undefined || !Number.isFinite(currentVal)) continue;

    const direction = Math.sign(currentVal); // +1 | -1 | 0
    if (direction === 0) continue;

    const weight = Math.abs(cell.ic);
    const vote   = direction * cell.ic; // +ve = bullish, -ve = bearish

    rawSum      += vote * weight;
    totalWeight += weight;

    const cat = sig.subtab ?? "other";
    catRaw.set(cat, (catRaw.get(cat) ?? 0) + vote * weight);
    catWeight.set(cat, (catWeight.get(cat) ?? 0) + weight);

    if (vote > 0) bullCount++;
    else if (vote < 0) bearCount++;

    // Driver chip eligibility: ignore the manifest's declared dir entirely —
    // only an individually significant cell (direction-agnostic z-test, same
    // Bonferroni correction as the scorecard) earns a spot, classified by
    // the measured vote sign, never a guessed one.
    if (vote !== 0 && cellStatus(cell, horizonH, 0, zCrit).status === "proven") {
      driverCandidates.push({
        key: sig.key, label: sig.label, value: currentVal,
        direction: vote > 0 ? "bull" : "bear", absIC: Math.abs(cell.ic),
      });
    }
  }

  // Strongest measured association first; cap each side at 6 (matches the
  // previous client-side cap, now applied to a measured rather than a
  // declared-direction list).
  const MAX_DRIVERS_PER_SIDE = 6;
  const drivers: BiasDriver[] = (["bull", "bear"] as const).flatMap((dir) =>
    driverCandidates
      .filter((d) => d.direction === dir)
      .sort((a, b) => b.absIC - a.absIC)
      .slice(0, MAX_DRIVERS_PER_SIDE)
      .map(({ absIC: _absIC, ...d }) => d),
  );

  const score     = totalWeight > 0 ? rawSum / totalWeight : 0;
  const meanAbsIC = scoredCount > 0 ? sumAbsIC / scoredCount : 0;
  const confidence: BiasResult["confidence"] =
    scoredCount >= MIN_SCORED_FOR_HIGH_CONFIDENCE && meanAbsIC >= IC_THRESHOLD_FOR_HIGH_CONFIDENCE
      ? "HIGH"
      : "LOW";
  // Suppress Bullish/Bearish labels until IC is proven — early noise reads as Neutral.
  const label: BiasResult["label"] = confidence === "LOW"
    ? "Neutral"
    : score > 0.05 ? "Bullish" : score < -0.05 ? "Bearish" : "Neutral";

  const categoryBiases: CategoryBias[] = [];
  for (const [cat, w] of catWeight) {
    const s = w > 0 ? (catRaw.get(cat) ?? 0) / w : 0;
    categoryBiases.push({
      category: cat,
      label: confidence === "LOW" ? "Neutral" : s > 0.05 ? "Bullish" : s < -0.05 ? "Bearish" : "Neutral",
      score: s,
    });
  }

  return { horizon_h: horizonH, label, score, bullCount, bearCount, confidence, categoryBiases, drivers };
}

// ── CSV export helpers ────────────────────────────────────────────────────────

/** Render scorecard as CSV matching scorecard.sample.csv shape. */
export function scorecardToCsv(cells: ReadonlyArray<ScoreCell>): string {
  const lines = ["signal,horizon_h,n,ic,hit_rate,base_rate"];
  for (const c of cells) {
    const ic  = c.ic        !== null ? c.ic.toFixed(3)        : "";
    const hr  = c.hit_rate  !== null ? c.hit_rate.toFixed(3)  : "";
    const br  = c.base_rate !== null ? c.base_rate.toFixed(3) : "";
    lines.push(`${c.signal},${c.horizon_h},${c.n},${ic},${hr},${br}`);
  }
  return lines.join("\n") + "\n";
}

/**
 * Render snapshots.csv matching snapshots.sample.csv shape.
 * Columns: ts_ms + every raw (derived=false) metric key in manifest order.
 * Only uses raw snapshot_metrics rows; derived signals are not included.
 */
export function buildSnapshotsCsv(store: MarketStore, symbol: string): string {
  const manifest   = loadManifest();
  const rawKeys    = manifest.metrics.filter((m) => !m.derived).map((m) => m.key);
  const timestamps = store.getSnapshotTimestamps(symbol);

  const header = ["ts_ms", ...rawKeys].join(",");
  const rows: string[] = [header];

  for (const ts of timestamps) {
    const metrics = store.getSnapshotMetrics(symbol, ts);
    const cols = [String(ts), ...rawKeys.map((k) => {
      const v = metrics[k];
      return v === undefined || v === null ? "" : String(v);
    })];
    rows.push(cols.join(","));
  }
  return rows.join("\n") + "\n";
}
