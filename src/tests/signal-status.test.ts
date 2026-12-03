/**
 * Unit tests for src/market/signalStatus.ts — the one implementation of
 * per-signal significance status, shared by the Signals scorecard
 * (src/market/api.ts) and the Bots page's gate-status badges
 * (src/dashboard/routes.ts). Previously this logic lived only as
 * untested client-side JS inside market.ejs.
 */

import { describe, it, expect } from "vitest";
import {
  invNormQuantile, dirFamily, expectedSign, countTests, computeZCrit,
  cellStatus, aggregateRowStatus,
} from "../market/signalStatus.js";

describe("invNormQuantile", () => {
  it("matches the uncorrected 95% two-tailed critical value at n_tests=1", () => {
    // alpha = 0.05, two-tailed → invNormQuantile(1 - 0.025) ≈ 1.96
    expect(invNormQuantile(0.975)).toBeCloseTo(1.96, 2);
  });

  it("matches a known Bonferroni-corrected value at n_tests=100", () => {
    // alpha = 0.05/100 = 0.0005, two-tailed → invNormQuantile(1 - 0.00025) ≈ 3.48
    expect(invNormQuantile(1 - 0.00025)).toBeCloseTo(3.48, 1);
  });

  it("returns ±Infinity at the domain edges", () => {
    expect(invNormQuantile(0)).toBe(-Infinity);
    expect(invNormQuantile(1)).toBe(Infinity);
  });
});

describe("dirFamily / expectedSign", () => {
  it("derives bear/bull from a dir string case-insensitively", () => {
    expect(dirFamily("dirBearPos")).toBe("bear");
    expect(dirFamily("dirBullHigh")).toBe("bull");
    expect(dirFamily(null)).toBeNull();
    expect(dirFamily(undefined)).toBeNull();
    expect(dirFamily("something-else")).toBeNull();
  });

  it("maps family to the expected IC sign", () => {
    expect(expectedSign("bear")).toBe(-1);
    expect(expectedSign("bull")).toBe(1);
    expect(expectedSign(null)).toBe(0);
  });
});

describe("countTests / computeZCrit", () => {
  it("counts only cells with a non-null IC", () => {
    const cells = [{ ic: 0.1 }, { ic: null }, { ic: -0.2 }, { ic: null }];
    expect(countTests(cells)).toBe(2);
  });

  it("returns Infinity when there are zero tests", () => {
    expect(computeZCrit([])).toBe(Infinity);
  });

  it("computes a Bonferroni z_crit that grows with more tests", () => {
    const oneTest    = [{ ic: 0.1 }];
    const hundredTests = Array.from({ length: 100 }, () => ({ ic: 0.1 }));
    expect(computeZCrit(hundredTests)).toBeGreaterThan(computeZCrit(oneTest));
    expect(computeZCrit(hundredTests)).toBeCloseTo(3.48, 1);
  });
});

describe("cellStatus", () => {
  const zCrit = 2.0;

  it("is 'warming' when the cell has no data", () => {
    expect(cellStatus(null, 24, 0, zCrit).status).toBe("warming");
    expect(cellStatus({ n: 0, ic: null }, 24, 0, zCrit).status).toBe("warming");
  });

  it("is 'insufficient' when n_eff falls below the minimum, with no z reported", () => {
    // n=100 over a 168h horizon → n_eff = floor(100/168) = 0
    const st = cellStatus({ n: 100, ic: 0.5 }, 168, 0, zCrit);
    expect(st.status).toBe("insufficient");
    expect(st.n_eff).toBe(0);
    expect(st.z).toBeNull();
  });

  it("is 'warming' when n_eff is sufficient but z doesn't clear zCrit", () => {
    // n=240 over 24h → n_eff=10; a tiny IC won't produce a large z
    const st = cellStatus({ n: 240, ic: 0.01 }, 24, 0, zCrit);
    expect(st.status).toBe("warming");
    expect(st.n_eff).toBe(10);
    expect(st.z).not.toBeNull();
  });

  it("is 'proven' when z clears zCrit and the sign matches the mapping", () => {
    // n=2400 over 24h → n_eff=100, more than enough for a large IC to clear z=2
    const st = cellStatus({ n: 2400, ic: 0.3 }, 24, 1, zCrit);
    expect(st.status).toBe("proven");
  });

  it("is 'check_dir' when z clears zCrit but the sign opposes the mapping", () => {
    const st = cellStatus({ n: 2400, ic: 0.3 }, 24, -1, zCrit);
    expect(st.status).toBe("check_dir");
  });

  it("is 'proven' regardless of sign when exp is 0 (unclassified)", () => {
    const stPos = cellStatus({ n: 2400, ic: 0.3 }, 24, 0, zCrit);
    const stNeg = cellStatus({ n: 2400, ic: -0.3 }, 24, 0, zCrit);
    expect(stPos.status).toBe("proven");
    expect(stNeg.status).toBe("proven");
  });

  it("clamps IC to ±0.999 before the Fisher transform so atanh never blows up", () => {
    expect(() => cellStatus({ n: 2400, ic: 1.0 }, 24, 1, zCrit)).not.toThrow();
    expect(() => cellStatus({ n: 2400, ic: -1.0 }, 24, 1, zCrit)).not.toThrow();
    const st = cellStatus({ n: 2400, ic: 1.0 }, 24, 1, zCrit);
    expect(Number.isFinite(st.z)).toBe(true);
  });
});

describe("aggregateRowStatus", () => {
  const zCrit = 2.0;
  // Positive IC, significant → matches exp=1 (proven), opposes exp=-1 (check_dir)
  const sigPositive = { horizon_h: 24, n: 2400, ic: 0.3 };
  // Negative IC, significant → opposes exp=1 (check_dir). n=4000 at a 72h
  // horizon is needed for n_eff to be large enough to clear zCrit here too.
  const sigNegative = { horizon_h: 72, n: 4000, ic: -0.3 };
  const warming     = { horizon_h: 4,  n: 240,  ic: 0.01 };

  it("is 'warming' when no cell is significant", () => {
    expect(aggregateRowStatus([warming], 1, zCrit)).toBe("warming");
  });

  it("is 'proven' when a significant cell matches the mapping and none mismatch", () => {
    expect(aggregateRowStatus([sigPositive, warming], 1, zCrit)).toBe("proven");
  });

  it("is 'check_dir' when any cell's sign opposes the mapping, even if another horizon is proven", () => {
    // sigPositive matches exp=1 (proven) while sigNegative opposes it (check_dir) —
    // mismatch must win the aggregate, same priority as the Signals scorecard's reconCell.
    expect(aggregateRowStatus([sigPositive, sigNegative], 1, zCrit)).toBe("check_dir");
  });

  it("empty cell list is 'warming'", () => {
    expect(aggregateRowStatus([], 1, zCrit)).toBe("warming");
  });
});
