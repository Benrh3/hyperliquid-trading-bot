/**
 * attachSignals coverage guard: forward-filling past the end of a signal
 * series must be impossible — candles with closeTime > seriesEnd receive null,
 * not the last known value.
 */

import { describe, it, expect } from "vitest";
import { attachSignals } from "../backtest.js";
import type { Candle } from "../events.js";

const INTERVAL = 3_600_000; // 1 h in ms

function makeCandle(ts: number): Candle {
  return { timestamp: ts, open: 1, high: 1, low: 1, close: 1, volume: 0 };
}

function candles(n: number, startMs = 0): Candle[] {
  return Array.from({ length: n }, (_, i) => makeCandle(startMs + i * INTERVAL));
}

describe("signal coverage guard — no forward-fill past series end", () => {
  it("nulls candles beyond the last signal capturedAt, not fills them with the last value", () => {
    // Signal series ends at ts=5h. Candles run to ts=8h.
    // Last real value is 9e-5 at ts=5h.  Candles 6h, 7h, 8h must be null.
    const cs = candles(9, 0);   // ts = 0,1,2,3,4,5,6,7,8 (×INTERVAL)

    const series = [
      { capturedAt: 3 * INTERVAL, value: 1e-5 },
      { capturedAt: 5 * INTERVAL, value: 9e-5 },  // last real signal
    ];

    attachSignals(cs, new Map([["sig", series]]));

    // Candles whose closeTime ≤ 5h: may have a real value
    expect(cs[4]!.signals!["sig"]).toBe(9e-5);   // closeTime = 5h, 5h ≤ 5h ✓

    // Candles whose closeTime > 5h: must be null (no carry-forward)
    expect(cs[5]!.signals!["sig"]).toBeNull();   // closeTime = 6h > 5h
    expect(cs[6]!.signals!["sig"]).toBeNull();   // closeTime = 7h > 5h
    expect(cs[7]!.signals!["sig"]).toBeNull();   // closeTime = 8h > 5h
    expect(cs[8]!.signals!["sig"]).toBeNull();   // closeTime = 9h > 5h
  });

  it("reports truncatedAt in coverage metadata when series ends before the last candle", () => {
    const cs = candles(5, 0);  // ts = 0,1,2,3,4 (×INTERVAL)

    const series = [
      { capturedAt: 2 * INTERVAL, value: 5e-5 },  // seriesEnd = 2h
    ];

    const cov = attachSignals(cs, new Map([["sig", series]]));
    expect(cov[0]!.truncatedAt).toBe(2 * INTERVAL);
  });

  it("reports truncatedAt=null when series covers the full candle window", () => {
    const cs = candles(4, 0);  // ts = 0,1,2,3 (×INTERVAL)

    // Last candle closeTime = 4h; last signal capturedAt = 4h → no truncation
    const series = [
      { capturedAt: 1 * INTERVAL, value: 1e-5 },
      { capturedAt: 4 * INTERVAL, value: 2e-5 },
    ];

    const cov = attachSignals(cs, new Map([["sig", series]]));
    expect(cov[0]!.truncatedAt).toBeNull();
  });

  it("reports truncatedAt=null when the signal series is empty", () => {
    const cs = candles(3, 0);
    const cov = attachSignals(cs, new Map([["sig", []]]));
    // Empty series: seriesEnd = -Infinity, closeTime > -Infinity always true,
    // but lastConsumedCapturedAt is never set so truncatedAt stays null.
    expect(cov[0]!.truncatedAt).toBeNull();
    expect(cs[0]!.signals!["sig"]).toBeNull();
    expect(cs[1]!.signals!["sig"]).toBeNull();
    expect(cs[2]!.signals!["sig"]).toBeNull();
  });
});
