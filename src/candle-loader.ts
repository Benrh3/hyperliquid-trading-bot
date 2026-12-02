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
 * Maximum plausible basis (spot vs its own perp, same open_time) in bps
 * before a spot candle is treated as a stale/placeholder tick rather than a
 * real trade, and excluded.
 *
 * Found empirically on UBTC (@142): its first 12 bars after the 2025-02-03
 * listing (4h candles, 2025-02-03T00:00 through 2025-02-08T08:00) print a
 * flat close of exactly 6969696 against a BTC perp price around 94k-102k —
 * a deviation of roughly 670,000-730,000 bps. The next 36 bars
 * (2025-02-08T12:00 through 2025-02-14T08:00) are flat at 7979573 against
 * BTC perp 95k-98k — roughly 800,000-830,000 bps. Both are non-market
 * placeholder ticks from a thin new listing, not real trades: a real BTC
 * spot/perp basis has never been observed anywhere near 2000bps (20%),
 * let alone 700,000bps.
 *
 * This is deliberately a general sanity bound on ANY symbol's spot-vs-perp
 * basis, not a UBTC-specific date cutoff — a hardcoded date is not
 * reproducible and silently goes stale; this threshold re-derives the
 * exclusion from the data every time it runs, and callers must report what
 * it excludes (count, dates, values) rather than discard it silently.
 */
export const SPOT_SANITY_MAX_BPS = 2_000;

export interface SanityExclusion {
  open_time: number;
  spotClose: number;
  refClose: number;
  deviationBps: number;
}

/**
 * Flags spot candles whose close deviates from the reference (that
 * symbol's own perp, same open_time) by more than maxBps. Returns the
 * excluded bars sorted by open_time — callers must print these (count,
 * reason, sample values), never drop them without a trace. See
 * SPOT_SANITY_MAX_BPS for why 2000bps and what triggered it historically.
 */
export function findSanityExclusions(
  spotPx: Map<number, number>,
  refPx: Map<number, number>,
  maxBps: number = SPOT_SANITY_MAX_BPS,
): SanityExclusion[] {
  const out: SanityExclusion[] = [];
  for (const [t, spot] of spotPx) {
    const ref = refPx.get(t);
    if (ref === undefined || ref === 0) continue;
    const deviationBps = Math.abs((spot - ref) / ref) * 1e4;
    if (deviationBps > maxBps) out.push({ open_time: t, spotClose: spot, refClose: ref, deviationBps });
  }
  return out.sort((a, b) => a.open_time - b.open_time);
}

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

export interface FetchCandlesResult { candles: FetchedCandle[]; malformed: Array<{ t: number; bucketMs: number }>; }

/**
 * Paginates candleSnapshot backward from endTime to startTime for one
 * coin+interval. Canary: HL returns both t (bucket start) and T (bucket
 * end) per candle. Verified live against BTC perp and UBTC spot 4h data:
 * T is the bucket's closed INCLUSIVE last millisecond, not an exclusive
 * next-bucket boundary — so T-t equals the interval length MINUS ONE
 * millisecond on every real candle (e.g. a 4h candle's T-t is
 * 14,400,000 - 1 = 14,399,999ms), not the interval length itself. A row
 * that fails even that relaxed check is refused — never stored with a
 * potentially wrong open_time, since this project has shipped three
 * separate bugs from exactly this family of timestamp-convention mistake
 * — but reported via `malformed` rather than aborting the whole fetch, so
 * one bad row doesn't take down an otherwise-good multi-thousand-row
 * fetch. Callers must print `malformed`, never drop it silently.
 */
export async function fetchCandles(
  info: InfoClient,
  coin: string,
  interval: string,
  startTime: number,
  endTime: number,
): Promise<FetchCandlesResult> {
  const intervalMs = INTERVAL_MS[interval];
  if (!intervalMs) throw new Error(`candle-loader: unknown interval "${interval}"`);

  const byT = new Map<number, FetchedCandle>();
  const malformed: Array<{ t: number; bucketMs: number }> = [];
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
      if (bucketMs !== intervalMs - 1) {
        malformed.push({ t, bucketMs });
        continue; // refused — not stored — but the fetch carries on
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

  return { candles: [...byT.values()].sort((a, b) => a.t - b.t), malformed };
}
