import { describe, it, expect, vi } from "vitest";
import {
  fetchCandles, candleCloseKnownAt, resolveCoinId, findSpotCoinByTokenId,
  findSanityExclusions, SPOT_SANITY_MAX_BPS,
} from "../candle-loader.js";

describe("findSanityExclusions", () => {
  it("flags a spot close that deviates from its perp reference beyond the sanity bound", () => {
    // Reproduces the real UBTC failure: a flat, non-market close against a
    // normal BTC perp price (~700,000bps deviation, far past the 2000bps bound).
    const spotPx = new Map([[1000, 6969696]]);
    const refPx  = new Map([[1000, 94098]]);
    const excluded = findSanityExclusions(spotPx, refPx);
    expect(excluded).toHaveLength(1);
    expect(excluded[0]!.open_time).toBe(1000);
    expect(excluded[0]!.deviationBps).toBeGreaterThan(SPOT_SANITY_MAX_BPS);
  });

  it("does not flag a normal basis within the sanity bound", () => {
    const spotPx = new Map([[1000, 59607], [2000, 59610]]);
    const refPx  = new Map([[1000, 59646], [2000, 59600]]); // a few bps either way
    expect(findSanityExclusions(spotPx, refPx)).toHaveLength(0);
  });

  it("skips bars with no reference price rather than flagging them", () => {
    const spotPx = new Map([[1000, 59607]]);
    const refPx  = new Map<number, number>(); // no perp data for this bar
    expect(findSanityExclusions(spotPx, refPx)).toHaveLength(0);
  });

  it("respects a custom bps threshold", () => {
    const spotPx = new Map([[1000, 100]]);
    const refPx  = new Map([[1000, 105]]); // 5% = 500bps deviation
    expect(findSanityExclusions(spotPx, refPx, 1000)).toHaveLength(0);
    expect(findSanityExclusions(spotPx, refPx, 100)).toHaveLength(1);
  });
});

describe("candle timestamp convention (canary)", () => {
  it("candleCloseKnownAt is open_time + interval, never open_time itself", () => {
    const openTime = Date.UTC(2026, 0, 1, 14, 0, 0);
    expect(candleCloseKnownAt(openTime, "1h")).toBe(openTime + 3_600_000);
    expect(candleCloseKnownAt(openTime, "1h")).toBeGreaterThan(openTime);
    expect(candleCloseKnownAt(openTime, "4h")).toBe(openTime + 14_400_000);
  });

  it("refuses to store a candle whose T-t isn't (interval - 1ms), without aborting the fetch", async () => {
    // Reproduces a real live response: a newly-listed market's genesis
    // candle came back 1ms short even of the correct (interval - 1ms)
    // inclusive-end convention. One bad row must not take down the rest
    // of an otherwise-good fetch.
    const badCandle  = { t: 1000, T: 1000 + 1_000, o: "1", h: "1", l: "1", c: "1", v: "1" }; // 1s bucket, requested "1h"
    const goodCandle = { t: 3_600_000, T: 3_600_000 + 3_600_000 - 1, o: "2", h: "2", l: "2", c: "2", v: "2" };
    const mockInfo = { candleSnapshot: vi.fn().mockResolvedValue([badCandle, goodCandle]) };
    const result = await fetchCandles(mockInfo as any, "HYPE", "1h", 0, 7_200_000);
    expect(result.candles.map((c) => c.t)).toEqual([3_600_000]);
    expect(result.malformed).toEqual([{ t: 1000, bucketMs: 1_000 }]);
  });

  it("accepts a candle whose T-t is exactly (interval - 1ms) — HL's inclusive bucket-end convention", async () => {
    const goodCandle = { t: 0, T: 3_600_000 - 1, o: "1", h: "2", l: "0.5", c: "1.5", v: "10" };
    const mockInfo = { candleSnapshot: vi.fn().mockResolvedValue([goodCandle]) };
    const result = await fetchCandles(mockInfo as any, "HYPE", "1h", 0, 3_600_000);
    expect(result.candles).toHaveLength(1);
    expect(result.candles[0]!.t).toBe(0);
    expect(result.candles[0]!.c).toBe(1.5);
    expect(result.malformed).toHaveLength(0);
  });

  it("stops after a single page when the response is smaller than the record cap", async () => {
    const mockInfo = {
      candleSnapshot: vi.fn().mockResolvedValue([
        { t: 0, T: 3_600_000 - 1, o: "1", h: "1", l: "1", c: "1", v: "1" },
        { t: 3_600_000, T: 7_200_000 - 1, o: "1", h: "1", l: "1", c: "1", v: "1" },
      ]),
    };
    const result = await fetchCandles(mockInfo as any, "HYPE", "1h", 0, 7_200_000);
    expect(mockInfo.candleSnapshot).toHaveBeenCalledTimes(1);
    expect(result.candles.map((c) => c.t)).toEqual([0, 3_600_000]);
  });
});

describe("resolveCoinId / findSpotCoinByTokenId", () => {
  const spotMeta = {
    tokens: [
      { tokenId: "0xhype", index: 150 },
      { tokenId: "0xubtc", index: 197 },
    ],
    universe: [
      { tokens: [150, 0], index: 107 },
      { tokens: [197, 0], index: 142 },
    ],
  };
  const spotCtxs = [{ coin: "@107" }, { coin: "@142" }];

  it("finds a token's USDC pair coin id by verified tokenId, never by name", () => {
    expect(findSpotCoinByTokenId("0xhype", spotMeta, spotCtxs)).toBe("@107");
    expect(findSpotCoinByTokenId("0xubtc", spotMeta, spotCtxs)).toBe("@142");
    expect(findSpotCoinByTokenId("0xnonexistent", spotMeta, spotCtxs)).toBeNull();
  });

  it("resolveCoinId returns the symbol itself for market='perp'", () => {
    expect(resolveCoinId("HYPE", "perp", spotMeta, spotCtxs)).toBe("HYPE");
    expect(resolveCoinId("BTC", "perp", spotMeta, spotCtxs)).toBe("BTC");
  });

  it("resolveCoinId returns null for an unregistered symbol's spot leg, rather than guessing", () => {
    expect(resolveCoinId("SOL", "spot", spotMeta, spotCtxs)).toBeNull();
  });
});
