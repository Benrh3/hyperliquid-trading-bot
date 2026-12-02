import { describe, it, expect, vi } from "vitest";
import {
  fetchCandles, candleCloseKnownAt, resolveCoinId, findSpotCoinByTokenId,
} from "../candle-loader.js";

describe("candle timestamp convention (canary)", () => {
  it("candleCloseKnownAt is open_time + interval, never open_time itself", () => {
    const openTime = Date.UTC(2026, 0, 1, 14, 0, 0);
    expect(candleCloseKnownAt(openTime, "1h")).toBe(openTime + 3_600_000);
    expect(candleCloseKnownAt(openTime, "1h")).toBeGreaterThan(openTime);
    expect(candleCloseKnownAt(openTime, "4h")).toBe(openTime + 14_400_000);
  });

  it("rejects a candle whose T-t does not match the requested interval", async () => {
    const badCandle = { t: 1000, T: 1000 + 1_000, o: "1", h: "1", l: "1", c: "1", v: "1" }; // 1s bucket, requested "1h"
    const mockInfo = { candleSnapshot: vi.fn().mockResolvedValue([badCandle]) };
    await expect(
      fetchCandles(mockInfo as any, "HYPE", "1h", 0, 2000),
    ).rejects.toThrow(/T-t/);
  });

  it("accepts a candle whose T-t matches the interval exactly", async () => {
    const goodCandle = { t: 0, T: 3_600_000, o: "1", h: "2", l: "0.5", c: "1.5", v: "10" };
    const mockInfo = { candleSnapshot: vi.fn().mockResolvedValue([goodCandle]) };
    const rows = await fetchCandles(mockInfo as any, "HYPE", "1h", 0, 3_600_000);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.t).toBe(0);
    expect(rows[0]!.c).toBe(1.5);
  });

  it("stops after a single page when the response is smaller than the record cap", async () => {
    const mockInfo = {
      candleSnapshot: vi.fn().mockResolvedValue([
        { t: 0, T: 3_600_000, o: "1", h: "1", l: "1", c: "1", v: "1" },
        { t: 3_600_000, T: 7_200_000, o: "1", h: "1", l: "1", c: "1", v: "1" },
      ]),
    };
    const rows = await fetchCandles(mockInfo as any, "HYPE", "1h", 0, 7_200_000);
    expect(mockInfo.candleSnapshot).toHaveBeenCalledTimes(1);
    expect(rows.map((r) => r.t)).toEqual([0, 3_600_000]);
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
