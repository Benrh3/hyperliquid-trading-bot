import { describe, it, expect } from "vitest";
import { Logger } from "../logger.js";

describe("Logger wf_cache", () => {
  it("returns null when no walk-forward has ever been cached", () => {
    const logger = new Logger(":memory:");
    expect(logger.getWfCache()).toBeNull();
  });

  it("round-trips a saved entry", () => {
    const logger = new Logger(":memory:");
    logger.saveWfCache({
      strategyId: "confluence", strategyName: "Confluence", coin: "HYPE",
      meanOosSharpe: 1.23, meanOosReturnPct: 45.6, pctBeatBH: 80, runAt: 1_700_000_000_000,
    });
    expect(logger.getWfCache()).toEqual({
      strategyId: "confluence", strategyName: "Confluence", coin: "HYPE",
      meanOosSharpe: 1.23, meanOosReturnPct: 45.6, pctBeatBH: 80, runAt: 1_700_000_000_000,
    });
  });

  it("overwrites the single row on a second save rather than accumulating rows", () => {
    const logger = new Logger(":memory:");
    logger.saveWfCache({
      strategyId: "confluence", strategyName: "Confluence", coin: "HYPE",
      meanOosSharpe: -1.11, meanOosReturnPct: -20, pctBeatBH: 10, runAt: 1,
    });
    logger.saveWfCache({
      strategyId: "trend-follow", strategyName: "Trend Follow", coin: "BTC",
      meanOosSharpe: 0.9, meanOosReturnPct: 15, pctBeatBH: 70, runAt: 2,
    });
    const cache = logger.getWfCache();
    expect(cache?.strategyId).toBe("trend-follow");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const count = (logger as any).db.prepare("SELECT COUNT(*) as n FROM wf_cache").get().n;
    expect(count).toBe(1);
  });
});
