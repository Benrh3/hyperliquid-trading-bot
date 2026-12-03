/**
 * Tests for CrossVenueFundingBasis's settled-funding-only accrual — the
 * 2026-12 fix for the predicted-vs-settled funding defect (research log:
 * bots were accruing from Venue.getFundingRate(), the live/predicted rate,
 * never from settled_funding).
 *
 * Covers:
 *   - Accrual uses settled_funding exactly, never the live rate in `rates`.
 *   - Accrual pauses at the first hour settled_funding doesn't have yet,
 *     rather than guessing or skipping ahead.
 *   - getBotState() has no partialAccrual contribution anywhere
 *     (unrealisedPnl=0, sessionPnl===capturedFunding-totalFees) and reports
 *     settledThrough honestly.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Logger } from "../logger.js";
import type { Venue, VenuePosition, OrderReceipt } from "../venue.js";

const HOUR_MS = 3_600_000;

class StubVenue implements Venue {
  readonly name: string;
  constructor(name: string) { this.name = name; }
  async openPosition():  Promise<OrderReceipt> { throw new Error("not used in this test"); }
  async closePosition(): Promise<OrderReceipt> { throw new Error("not used in this test"); }
  async checkTradingReady() { /* no-op */ }
  async getPosition(): Promise<VenuePosition | null> { return null; }
  async getFundingRate(): Promise<number | null> { return 0; } // live rate — must never drive accrual
  async getMarkPrice():   Promise<number | null> { return 50_000; }
  async getAccountEquity(): Promise<number | null> { return 10_000; }
  async getAllPositions():  Promise<VenuePosition[]> { return []; }
}

function seedSettled(logger: Logger, venue: string, coin: string, hourTs: number, rate: number): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = (logger as any).db;
  db.prepare(
    "INSERT INTO settled_funding (venue, coin, hour_ts, rate, source_endpoint, fetched_at) VALUES (?,?,?,?,?,?)",
  ).run(venue, coin, hourTs, rate, "test", Date.now());
}

describe("CrossVenueFundingBasis — settled-only accrual", () => {
  let logger: Logger;
  let hlVenue: StubVenue;
  let dydxVenue: StubVenue;

  beforeEach(() => {
    logger    = new Logger(":memory:");
    hlVenue   = new StubVenue("hyperliquid");
    dydxVenue = new StubVenue("dydx");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function makePositionedStrategy(startBucket: number) {
    const { CrossVenueFundingBasis } = await import("../cross-venue-funding.js");
    const strategy = new CrossVenueFundingBasis(hlVenue, dydxVenue, "HYPE", 1_000, logger);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const s = strategy as any;
    s.positioned  = true;
    s.shortVenue  = "hyperliquid";
    s.longVenue   = "dydx";
    s.lastBucket  = startBucket;
    s.rates       = { hyperliquid: 0.00009999, dydx: 0.00009999 }; // deliberately wrong-looking live rate
    return strategy;
  }

  it("accrues the settled rate difference, never the live rate in `rates`", async () => {
    const baseBucket = 1_000_000; // arbitrary fixed hour index
    vi.setSystemTime(baseBucket * HOUR_MS);

    const strategy = await makePositionedStrategy(baseBucket - 1);
    seedSettled(logger, "hyperliquid", "HYPE", (baseBucket - 1) * HOUR_MS, 0.00002);
    seedSettled(logger, "dydx",        "HYPE", (baseBucket - 1) * HOUR_MS, 0.00001);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (strategy as any).poll();

    const state = strategy.getBotState();
    // (0.00002 - 0.00001) * 1000 = 0.01 — the settled difference, not the
    // live `rates` values (which would have given 0 since they're equal).
    expect(state.capturedFunding).toBeCloseTo(0.01, 10);
    expect(state.tradeCount).toBe(1); // 1 period accrued
  });

  it("pauses at the first hour without settled data, rather than skipping or guessing", async () => {
    const baseBucket = 2_000_000;
    // Position opened 3 hours ago; settled data exists for hour 0 and hour 2, but NOT hour 1.
    const startBucket = baseBucket - 3;
    vi.setSystemTime(baseBucket * HOUR_MS);

    const strategy = await makePositionedStrategy(startBucket);
    seedSettled(logger, "hyperliquid", "HYPE", startBucket * HOUR_MS,       0.00002);
    seedSettled(logger, "dydx",        "HYPE", startBucket * HOUR_MS,       0.00001);
    // hour startBucket+1 deliberately missing
    seedSettled(logger, "hyperliquid", "HYPE", (startBucket + 2) * HOUR_MS, 0.00003);
    seedSettled(logger, "dydx",        "HYPE", (startBucket + 2) * HOUR_MS, 0.00001);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (strategy as any).poll();

    const state = strategy.getBotState();
    // Only the first hour (startBucket) should have accrued — the gap at
    // startBucket+1 must stop the cursor, even though startBucket+2 exists.
    expect(state.tradeCount).toBe(1);
    expect(state.capturedFunding).toBeCloseTo(0.01, 10);
    expect(state.settledThrough).toBe((startBucket + 1) * HOUR_MS);

    // Now fill the gap and poll again — accrual should resume and catch up
    // both remaining hours in order.
    seedSettled(logger, "hyperliquid", "HYPE", (startBucket + 1) * HOUR_MS, 0.00002);
    seedSettled(logger, "dydx",        "HYPE", (startBucket + 1) * HOUR_MS, 0.00001);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (strategy as any).poll();

    const state2 = strategy.getBotState();
    expect(state2.tradeCount).toBe(3);
    // hour0: (0.00002-0.00001)*1000=0.01; hour1 (just filled): 0.01; hour2: (0.00003-0.00001)*1000=0.02
    expect(state2.capturedFunding).toBeCloseTo(0.04, 10);
    expect(state2.settledThrough).toBe((startBucket + 3) * HOUR_MS);
  });

  it("advances lastBucket while flat, so no backlog builds for a later position open", async () => {
    const baseBucket = 3_000_000;
    vi.setSystemTime(baseBucket * HOUR_MS);

    const { CrossVenueFundingBasis } = await import("../cross-venue-funding.js");
    const strategy = new CrossVenueFundingBasis(hlVenue, dydxVenue, "HYPE", 1_000, logger);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const s = strategy as any;
    s.positioned = false;
    s.lastBucket = baseBucket - 10; // large gap while flat

    await s.poll();

    expect(s.lastBucket).toBe(baseBucket);
    expect(strategy.getBotState().capturedFunding).toBe(0);
  });

  it("getBotState() has no partial/live-extrapolated component anywhere", async () => {
    const baseBucket = 4_000_000;
    vi.setSystemTime(baseBucket * HOUR_MS + HOUR_MS / 2); // mid-hour, to exercise the old partialAccrual path if it existed

    const strategy = await makePositionedStrategy(baseBucket);
    const state = strategy.getBotState();

    expect(state.unrealisedPnl).toBe(0);
    expect(state.sessionPnl).toBe(state.realisedPnl);
    expect(state.equity).toBe(1_000); // untouched notional, no partial blended in
    expect(state.settledThrough).toBe(baseBucket * HOUR_MS);
  });
});
