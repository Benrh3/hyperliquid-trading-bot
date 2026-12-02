// src/candle-loader.ts
// Shared Hyperliquid candle fetch + spot-leg resolution for the `candles`
// table (migration 018). Used by scripts/backfill-candles.ts and
// scripts/perp-spot-carry.ts; intended for the Market chart rebuild too.
//
// TIMESTAMP CONVENTION — same bug family as the rollup lookahead and the
// settled_funding hour_ts convention (research log 2026-08-20 and
// 2026-09-23): open_time is the START of the bucket. candleCloseKnownAt()
// below is the only correct way to ask "when is this candle's close
// actually knowable" — never open_time itself.

import type { InfoClient } from "@nktkas/hyperliquid";

export type Market = "perp" | "spot";

export const INTERVAL_MS: Record<string, number> = {
  "1h": 3_600_000,
  "4h": 14_400_000,
  "1d": 86_400_000,
};

const CANDLE_CAP = 5_000; // HL candleSnapshot's per-request/pagination-chain record cap

/**
 * Hyperliquid spot token used as a symbol's spot leg for the candle store.
 * Deliberately separate from src/market/poller.ts's CANONICAL_SPOT_TOKEN_IDS
 * (which resolves a symbol's own native token for the snapshot poller's
 * spot_mark_px / circulating-supply metrics — today HYPE only). This map is
 * about which spot market stands in as a carry trade's hedge leg, not which
 * token a symbol natively is.
 *
 * HYPE: the native HYPE token (same tokenId poller.ts uses).
 * BTC: Hyperliquid has no native BTC spot market — only the perp. UBTC
 *   (Unit's MPC-custodied wrapped BTC) is the nearest HL-native equivalent.
 *   Chosen after verifying: listed 2025-02-03; backing is a 2-of-3 MPC
 *   custodial bridge (Unit, Hyperliquid Labs, Infinite Field) with no
 *   independent audit or proof-of-reserves found; peg to BTC perp measured
 *   at mean 0.02bps / std 6.75bps spread from 2025-03-05 onward (one
 *   100bps+ outlier bar in 22 months); 24h volume ~$28M vs BTC perp's
 *   ~$4.55B (~165x) and thin top-of-book — real size cannot be hedged on
 *   UBTC today. This is a deliberate, documented proxy choice, not a
 *   default; XBTC (the other BTC-named spot token) was rejected — it has
 *   essentially no trading history.
 */
export const SPOT_LEG_TOKEN_IDS: Record<string, string> = {
  HYPE: "0x0d01dc56dcaaca66ad901c959b4011ec",
  BTC:  "0x8f254b963e8468305d409b33aa137c67", // UBTC
};

/**
 * Earliest candle a spot leg's history should be trusted from. UBTC's first
 * ~11 days after its 2025-02-03 listing contain flat, non-market close
 * prices (confirmed empirically: 6969696 then 7979573 repeating for days,
 * off BTC's real price by 700,000+ bps) — placeholder ticks from a thin new
 * listing, not real trades. Rows before this date must not be loaded.
 */
export const SPOT_LEG_BACKFILL_START: Record<string, number> = {
  BTC: new Date("2025-03-05T00:00:00Z").getTime(),
};

interface SpotMetaLike { tokens: { tokenId: string; index: number }[]; universe: { tokens: number[]; index: number }[]; }
interface SpotCtxLike { coin: string; }

/**
 * Finds a token's USDC spot pair coin id (e.g. "@142") by verified tokenId
 * — never by display name. HL spot listings are permissionless, so a name
 * match risks picking an imposter token (same reasoning as
 * src/market/poller.ts's resolveSpotPair, reimplemented here generically
 * since that function is hardwired to poller.ts's own HYPE-only map).
 */
export function findSpotCoinByTokenId(
  tokenId: string,
  spotMeta: SpotMetaLike,
  spotCtxs: SpotCtxLike[],
): string | null {
  const token = spotMeta.tokens.find((t) => t.tokenId === tokenId);
  if (!token) return null;
  const pair = spotMeta.universe.find((p) => p.tokens.length === 2 && p.tokens[0] === token.index && p.tokens[1] === 0);
  if (!pair) return null;
  const ctx = spotCtxs.find((c) => c.coin === `@${pair.index}`);
  return ctx?.coin ?? null;
}

/**
 * Resolves the HL coin id to query candleSnapshot with, for a symbol+market
 * pair. Returns null — loudly, for the caller to report, never a guess —
 * when market is "spot" and no verified spot leg is registered for symbol.
 */
export function resolveCoinId(
  symbol: string,
  market: Market,
  spotMeta: SpotMetaLike,
  spotCtxs: SpotCtxLike[],
): string | null {
  if (market === "perp") return symbol;
  const tokenId = SPOT_LEG_TOKEN_IDS[symbol];
  if (!tokenId) return null;
  return findSpotCoinByTokenId(tokenId, spotMeta, spotCtxs);
}

/** The earliest moment a candle's close is actually knowable — its bucket end, never its open_time. */
export function candleCloseKnownAt(open_time: number, interval: string): number {
  const ms = INTERVAL_MS[interval];
  if (!ms) throw new Error(`candle-loader: unknown interval "${interval}"`);
  return open_time + ms;
}

export interface FetchedCandle { t: number; o: number; h: number; l: number; c: number; v: number; }

/**
 * Paginates candleSnapshot backward from endTime to startTime for one
 * coin+interval. Canary: HL returns both t (bucket start) and T (bucket
 * end) per candle; every row's T-t MUST equal the interval's millisecond
 * length. A row that fails this is refused — not stored with a potentially
 * wrong open_time — since this project has shipped three separate bugs
 * from exactly this family of timestamp-convention mistake.
 */
export async function fetchCandles(
  info: InfoClient,
  coin: string,
  interval: string,
  startTime: number,
  endTime: number,
): Promise<FetchedCandle[]> {
  const intervalMs = INTERVAL_MS[interval];
  if (!intervalMs) throw new Error(`candle-loader: unknown interval "${interval}"`);

  const byT = new Map<number, FetchedCandle>();
  let cursor = endTime;

  while (true) {
    const res = (await info.candleSnapshot({
      coin, interval: interval as any, startTime, endTime: cursor,
    })) as unknown as Array<Record<string, unknown>>;
    if (!res || res.length === 0) break;

    for (const raw of res) {
      const t = raw["t"] as number;
      const T = raw["T"] as number;
      const bucketMs = T - t;
      if (bucketMs !== intervalMs) {
        throw new Error(
          `candle-loader canary: ${coin} ${interval} candle at t=${new Date(t).toISOString()} ` +
          `has T-t=${bucketMs}ms, expected ${intervalMs}ms — refusing to store a malformed bucket.`,
        );
      }
      byT.set(t, {
        t,
        o: Number(raw["o"]), h: Number(raw["h"]), l: Number(raw["l"]),
        c: Number(raw["c"]), v: Number(raw["v"]),
      });
    }

    const earliest = Math.min(...res.map((r) => r["t"] as number));
    if (earliest <= startTime || res.length < CANDLE_CAP) break;
    cursor = earliest - 1;
  }

  return [...byT.values()].sort((a, b) => a.t - b.t);
}
