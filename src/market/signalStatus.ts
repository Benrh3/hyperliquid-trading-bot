// src/market/signalStatus.ts
// The ONE implementation of per-signal significance status — consumed by
// both the Market Signals scorecard (src/market/api.ts → market.ejs) and
// the Bots page's gate-status badges (src/dashboard/routes.ts → bots.ejs).
// This used to live only as client-side JS inside market.ejs; if the two
// pages computed it separately they could disagree, and the site would be
// lying on one of them.
//
// The gate: a two-tailed z-test on the Fisher-transformed IC, using an
// effective sample size (n_eff = floor(n / horizon_hours)) to correct for
// hourly-sampled forward-return windows overlapping almost completely, and
// a Bonferroni-corrected critical value to correct for running many
// simultaneous tests at once.

export type SignalFamily = "bear" | "bull" | null;
export type CellStatusKind = "insufficient" | "proven" | "check_dir" | "warming";

export interface CellStatusResult {
  status: CellStatusKind;
  n_eff:  number | null;
  z:      number | null;
}

/** Below this effective sample size, a z-score is not meaningful. */
export const MIN_N_EFF = 10;

/**
 * Peter Acklam's rational approximation to the standard normal inverse CDF
 * (probit). Relative error < 1.15e-9 — plenty for a Bonferroni z_crit.
 */
export function invNormQuantile(p: number): number {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02,
              1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00];
  const b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02,
              6.680131188771972e+01, -1.328068155288572e+01];
  const c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00,
              -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00];
  const d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00, 3.754408661907416e+00];
  const plow = 0.02425, phigh = 1 - plow;
  let q: number, r: number;
  if (p < plow) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
           ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  if (p <= phigh) {
    q = p - 0.5;
    r = q * q;
    return (((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q /
           (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
  }
  q = Math.sqrt(-2 * Math.log(1 - p));
  return -(((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
           ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
}

/** Derives family from a manifest dir string: dirBear* → 'bear', dirBull* → 'bull'. */
export function dirFamily(dirStr: string | null | undefined): SignalFamily {
  if (!dirStr) return null;
  if (/bear/i.test(dirStr)) return "bear";
  if (/bull/i.test(dirStr)) return "bull";
  return null;
}

/** Expected IC sign: bear-mapped signals should have negative IC, bull-mapped positive. */
export function expectedSign(family: SignalFamily): -1 | 0 | 1 {
  if (family === "bear") return -1;
  if (family === "bull") return 1;
  return 0;
}

/**
 * Total (signal, horizon) cells actually tested — the Bonferroni
 * correction's n_tests, computed from the data on hand rather than
 * hardcoded, so it stays correct as signals are added or dropped.
 */
export function countTests(cells: ReadonlyArray<{ ic: number | null }>): number {
  let n = 0;
  for (const c of cells) if (c.ic !== null) n++;
  return n;
}

/** Bonferroni-corrected two-tailed critical z for the given cell set. */
export function computeZCrit(cells: ReadonlyArray<{ ic: number | null }>): number {
  const nTests = countTests(cells);
  return nTests > 0 ? invNormQuantile(1 - 0.025 / nTests) : Infinity;
}

/**
 * Per-cell significance status. exp is the expected IC sign from the
 * signal's declared mapping (-1 bear, +1 bull, 0 unclassified/no check).
 */
export function cellStatus(
  cell: { n: number; ic: number | null } | null | undefined,
  horizonHours: number,
  exp: -1 | 0 | 1,
  zCrit: number,
): CellStatusResult {
  if (!cell || cell.ic === null) return { status: "warming", n_eff: null, z: null };
  const nEff = Math.floor(cell.n / horizonHours);
  if (nEff < MIN_N_EFF) return { status: "insufficient", n_eff: nEff, z: null };
  const icClamped = Math.max(-0.999, Math.min(0.999, cell.ic));
  const z = Math.atanh(icClamped) * Math.sqrt(nEff - 3);
  if (Math.abs(z) < zCrit) return { status: "warming", n_eff: nEff, z };
  const sign = Math.sign(cell.ic);
  if (exp === 0 || sign === 0 || sign === exp) return { status: "proven", n_eff: nEff, z };
  return { status: "check_dir", n_eff: nEff, z };
}

export type RowStatus = "warming" | "check_dir" | "proven";

/**
 * The same multi-horizon aggregation the Signals scorecard's Check column
 * uses (market.ejs's reconCell): a sign-mismatch at any horizon is the
 * most alarming state and wins even if another horizon is proven; absent
 * that, any proven horizon wins; otherwise warming (this also covers
 * insufficient-only cells, same as the scorecard's own aggregate).
 * Used to drive the Bots page's gate-status badge for strategies that
 * declare signalKeys, so it can never show a different answer than the
 * Market page would for the same signal.
 */
export function aggregateRowStatus(
  cellsForSignal: ReadonlyArray<{ horizon_h: number; n: number; ic: number | null }>,
  exp: -1 | 0 | 1,
  zCrit: number,
): RowStatus {
  let anyProven = false, anyMismatch = false;
  for (const cell of cellsForSignal) {
    const st = cellStatus(cell, cell.horizon_h, exp, zCrit);
    if (st.status === "proven") anyProven = true;
    if (st.status === "check_dir") anyMismatch = true;
  }
  if (anyMismatch) return "check_dir";
  if (anyProven) return "proven";
  return "warming";
}
