import { liveModeLabel, liveModeDescription } from "./mode-label.js";
import { Router } from "express";
import { join } from "path";
import { RSI } from "technicalindicators";
import { config, coins } from "../config.js";
import { runBacktest, fetchCandles, fetchCandlesByRange, runFundingBasisBacktest, fetchFundingHistory, attachSignals, BACKTEST_INTERVAL_MS, resolveEffectiveStop } from "../backtest.js";
import { alignFundingRows } from "../chart-utils.js";
import { makeCacheKey, isValidCoin, isValidInterval } from "../candle-cache-utils.js";
import { InfoClient, HttpTransport } from "@nktkas/hyperliquid";
import { CANDLE_STRATEGIES, STRATEGY_REGISTRY } from "../strategy/registry.js";
import { STRUCTURAL_DEFAULT_FUNDING_RATE } from "../strategy/funding-extreme.js";
import { generateParamGrid } from "../strategy/param-grid.js";
import { INDICATOR_REGISTRY } from "../strategy/indicators.js";
import { saveCustomDef, deleteCustomDef, customDefToRegistryEntry } from "../strategy/custom-strategy.js";
import type { CustomStrategyDef } from "../strategy/custom-strategy.js";
import type { Logger, WfCache } from "../logger.js";
import type { BotState } from "./server.js";
import type { Strategy } from "../strategy/base.js";
import type { Feed } from "../feed.js";
import type { Executor } from "../executor.js";
import type { BotManager, BotsFile, OrphanedPosition, WfSnapshot } from "../bot-manager.js";
import type { DydxFundingPoller } from "../dydx-funding.js";
import type { FundingMatrixPoller } from "../funding-matrix.js";
import type { MarketStore } from "../market/store.js";
import { createMarketRouter } from "../market/api.js";
import { buildScorecard, SCORING_HORIZONS_H } from "../market/scoring.js";
import { loadManifest } from "../market/manifest.js";
import { aggregateRowStatus, computeZCrit, dirFamily, expectedSign } from "../market/signalStatus.js";

// ── Funding rate cache & helpers ─────────────────────────────────────────────

// Funding-rate dashboard always reads from mainnet regardless of execution network.
const HL_INFO_ENDPOINT = "https://api.hyperliquid.xyz/info";

interface CachedFundingItem {
  coin: string;
  currentRate: number;
  annualizedRate: number;
  predictedNextRate: number;
  avgRate24h: number;
  attractiveness: "green" | "amber" | "red";
  volume24h: number;
}

interface FundingHistEntry {
  rates: number[];
  times: number[];
  expiresAt: number;
}

// Symbol → full name for display in dropdowns
const COIN_NAMES: Record<string, string> = {
  BTC:      "Bitcoin",
  ETH:      "Ethereum",
  SOL:      "Solana",
  HYPE:     "Hyperliquid",
  XRP:      "Ripple",
  DOGE:     "Dogecoin",
  ADA:      "Cardano",
  AVAX:     "Avalanche",
  LINK:     "Chainlink",
  DOT:      "Polkadot",
  MATIC:    "Polygon",
  UNI:      "Uniswap",
  ATOM:     "Cosmos",
  LTC:      "Litecoin",
  NEAR:     "NEAR Protocol",
  ARB:      "Arbitrum",
  OP:       "Optimism",
  APT:      "Aptos",
  SUI:      "Sui",
  INJ:      "Injective",
  TIA:      "Celestia",
  SEI:      "Sei",
  PYTH:     "Pyth Network",
  JTO:      "Jito",
  JUP:      "Jupiter",
  W:        "Wormhole",
  ZRO:      "LayerZero",
  RNDR:     "Render",
  FTM:      "Fantom",
  AAVE:     "Aave",
  WLD:      "Worldcoin",
  WIF:      "dogwifhat",
  BONK:     "Bonk",
  ORDI:     "Ordinals",
  STRK:     "Starknet",
  MANTA:    "Manta Network",
  NEIRO:    "Neiro",
  GOAT:     "Goat",
  PNUT:     "Peanut the Squirrel",
  MOVE:     "Movement",
  VIRTUAL:  "Virtuals Protocol",
  AI16Z:    "ai16z",
  TRUMP:    "Official Trump",
  BERA:     "Berachain",
  IP:       "Story Protocol",
  KAITO:    "Kaito",
  LAYER:    "Solayer",
  SHIB:     "Shiba Inu",
};

function coinDisplayName(coin: string): string {
  return COIN_NAMES[coin] ? `${coin} - ${COIN_NAMES[coin]}` : coin;
}

let fundingTopCache: { items: CachedFundingItem[]; expiresAt: number } | null = null;
const fundingHistCache = new Map<string, FundingHistEntry>();

async function hlPost<T>(body: Record<string, unknown>): Promise<T> {
  const resp = await fetch(HL_INFO_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!resp.ok) throw new Error(`HL API ${resp.status}: ${resp.statusText}`);
  return resp.json() as Promise<T>;
}

async function getCoinHistory(coin: string): Promise<{ rates: number[]; times: number[] }> {
  const now = Date.now();
  const cached = fundingHistCache.get(coin);
  if (cached && cached.expiresAt > now) return { rates: cached.rates, times: cached.times };

  type HistRecord = { fundingRate: string; time: number };
  const records = await hlPost<HistRecord[]>({
    type: "fundingHistory",
    coin,
    startTime: now - 7 * 24 * 3_600_000,
  });
  const rates = records.map((r) => parseFloat(r.fundingRate));
  const times = records.map((r) => Number(r.time));
  fundingHistCache.set(coin, { rates, times, expiresAt: now + 3_600_000 });
  return { rates, times };
}

function computeAttractiveness(rates: number[]): "green" | "amber" | "red" {
  if (rates.length === 0) return "red";
  const avg = rates.reduce((s, r) => s + r, 0) / rates.length;
  const negFrac = rates.filter((r) => r < 0).length / rates.length;
  if (avg <= 0 || negFrac > 0.4) return "red";
  const absRates = rates.map(Math.abs).sort((a, b) => a - b);
  const median = absRates[Math.floor(absRates.length / 2)];
  const hasSpike = median > 0 && rates.some((r) => Math.abs(r) > 5 * median);
  if (avg > 0.00005 && negFrac < 0.2 && !hasSpike) return "green";
  return "amber";
}

async function buildFundingTop(): Promise<CachedFundingItem[]> {
  type UniverseItem = { name: string };
  type AssetCtxItem = { funding: string; dayNtlVlm: string; premium: string };
  const [meta, ctxs] = await hlPost<[{ universe: UniverseItem[] }, AssetCtxItem[]]>({
    type: "metaAndAssetCtxs",
  });

  const allPairs = meta.universe
    .map((u, i) => ({ name: u.name, ctx: ctxs[i] }))
    .filter((p) => p.ctx);

  const byVolume = [...allPairs].sort((a, b) => parseFloat(b.ctx.dayNtlVlm) - parseFloat(a.ctx.dayNtlVlm));
  const pairs = byVolume.slice(0, 25);

  // Always include HYPE even if it falls outside the top 25 by volume
  const ALWAYS_INCLUDE = ["HYPE"];
  for (const must of ALWAYS_INCLUDE) {
    if (!pairs.find((p) => p.name === must)) {
      const extra = allPairs.find((p) => p.name === must);
      if (extra) pairs.push(extra);
    }
  }

  const settled = await Promise.allSettled(
    pairs.map(async ({ name, ctx }): Promise<CachedFundingItem> => {
      const currentRate = parseFloat(ctx.funding);
      const premium = parseFloat(ctx.premium);
      const predictedNextRate = Math.min(0.0005, Math.max(-0.0005, premium)) + 0.0001;

      const { rates } = await getCoinHistory(name).catch(() => ({ rates: [] as number[], times: [] as number[] }));
      const last24h = rates.slice(-24);
      const avgRate24h =
        last24h.length > 0 ? last24h.reduce((s, r) => s + r, 0) / last24h.length : currentRate;
      // Annualising a single hourly print amplifies one hour's noise by
      // 8760x. Use the trailing 24h average instead — still a snapshot, but
      // one hour's outlier can no longer single-handedly produce the figure.
      const annualizedRate = avgRate24h * 8760;

      return {
        coin: name,
        currentRate,
        annualizedRate,
        predictedNextRate,
        avgRate24h,
        attractiveness: computeAttractiveness(rates),
        volume24h: parseFloat(ctx.dayNtlVlm),
      };
    }),
  );

  return settled
    .filter((r): r is PromiseFulfilledResult<CachedFundingItem> => r.status === "fulfilled")
    .map((r) => r.value);
}

// ─────────────────────────────────────────────────────────────────────────────

function formatUptime(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return `${h}h ${m}m ${s}s`;
}

// Most-recent walk-forward aggregate — backs the Overview "Best Strategy" tile.
// Persisted in bot.db (wf_cache table, see Logger.getWfCache/saveWfCache) rather
// than a flat file, so it survives restarts and is covered by the DB backup.
// A floor (meanOosSharpe > 0) is applied where this is read for display — see
// the /api/overview handler below — not here, since the retire-bot snapshot
// use below wants the raw last run regardless of whether it cleared the floor.

export function createRouter(
  logger: Logger,
  state: BotState,
  strategies: Strategy[] = [],
  feed?: Feed,
  executor?: Executor,
  laneManager?: BotManager,
  dydxPoller?: DydxFundingPoller,
  fundingMatrix?: FundingMatrixPoller,
  marketStore?: MarketStore,
): Router {
  const router = Router();

  // ── Shared locals for _nav.ejs ──────────────────────────────────────────
  router.use((req, res, next) => {
    res.locals.currentPath = req.path;
    res.locals.pillar = req.path.startsWith("/market")   ? "market"
                    : req.path.startsWith("/research") ? "research"
                    : "bot";
    res.locals.network = res.locals.network ?? config.exchange.network;
    next();
  });

  // ── Page routes ─────────────────────────────────────────────────────────

  router.get("/", (_req, res) => {
    const trades = logger.getRecentTrades(1000);
    const events = logger.getEventLog(20);
    const primaryCoin  = coins[0];
    const primaryPrice = state.lastPrices[primaryCoin] ?? { mid: 0, bid: 0, ask: 0 };
    res.render("index", {
      state,
      events,
      tradeCount:  trades.length,
      uptime:      formatUptime(process.uptime()),
      coins,
      coin:        primaryCoin,
      network:     config.exchange.network,
      strategy:    config.strategy.type,
      interval:    state.currentInterval,
      primaryPrice,
    });
  });

  router.get("/market", (_req, res) => {
    res.render("market", {
      title:   "HYPE Market",
      network: config.exchange.network,
    });
  });

  router.get("/trades", (_req, res) => {
    const { trades, total } = logger.getFilteredTradesWithCumulative({ success: 1, limit: 200 });
    const stats        = logger.getTradeStats({ success: 1 });
    const options      = logger.getTradeFilterOptions();
    const activeBotIds = (laneManager?.getBotStates() ?? []).map((b) => b.id);
    res.render("trades", { trades, total, stats, options, activeBotIds });
  });

  router.get("/api/trades", (req, res) => {
    const limit  = Math.min(parseInt(typeof req.query.limit  === "string" ? req.query.limit  : "200") || 200, 500);
    const offset = parseInt(typeof req.query.offset === "string" ? req.query.offset : "0") || 0;
    const botId    = typeof req.query.botId    === "string" ? req.query.botId    : undefined;
    const strategy = typeof req.query.strategy === "string" ? req.query.strategy : undefined;
    const coin     = typeof req.query.coin     === "string" ? req.query.coin     : undefined;
    const success  = typeof req.query.success  === "string" ? parseInt(req.query.success) : undefined;
    const live     = typeof req.query.live     === "string" ? parseInt(req.query.live)    : undefined;

    const { trades, total } = logger.getFilteredTradesWithCumulative({ botId, strategy, coin, success, live, limit, offset });
    const stats        = logger.getTradeStats({ botId, strategy, coin, success, live });
    const options      = logger.getTradeFilterOptions();
    const activeBotIds = (laneManager?.getBotStates() ?? []).map((b) => b.id);
    res.json({ trades, total, stats, options, activeBotIds, hasMore: offset + trades.length < total });
  });

  router.get("/backtest", (_req, res) => {
    res.render("backtest", {
      coin:              config.exchange.coin,
      network:           config.exchange.network,
      registry:          STRATEGY_REGISTRY,
      defaultStopLoss:   config.risk.stopLossPercent,
    });
  });

  router.post("/api/backtest/run", async (req, res) => {
    try {
      const {
        strategyId,
        coin,
        interval   = "1h",
        candles:   candleLimit = 1000,
        rangeDays,
        strategyParams = {},
        initialEquity  = 1000,
        commissionPct  = 0.05,    // received as % (e.g. 0.05 = 0.05%/side), matches live TAKER_FEE_PER_SIDE
        stopLossPct    = config.risk.stopLossPercent,
      } = req.body as {
        strategyId:      string;
        coin:            string;
        interval?:       string;
        candles?:        number;
        rangeDays?:      number;
        strategyParams?: Record<string, number>;
        initialEquity?:  number;
        commissionPct?:  number;
        stopLossPct?:    number;
      };

      if (!strategyId || !coin) {
        res.status(400).json({ error: "strategyId and coin are required" });
        return;
      }

      const entry = STRATEGY_REGISTRY.find(
        (e) => e.id === strategyId && e.isCandleStrategy && e.factory !== null,
      );
      if (!entry || !entry.factory) {
        res.status(400).json({ error: `Unknown candle strategy: ${strategyId}` });
        return;
      }

      let candles: Awaited<ReturnType<typeof fetchCandles>>;
      if (rangeDays && rangeDays > 0) {
        const endTime   = Date.now();
        const startTime = endTime - rangeDays * 86_400_000;
        candles = await fetchCandlesByRange(coin.toUpperCase(), interval, startTime, endTime);
      } else {
        const limit = Math.min(parseInt(String(candleLimit)) || 1000, 5000);
        candles = await fetchCandles(coin.toUpperCase(), interval, limit);
      }
      if (candles.length === 0) {
        res.status(400).json({ error: "No candle data returned for this coin/interval" });
        return;
      }

      // Attach all available Market signal data for HYPE backtests.
      // Covers every signalForScoring metric so any signal-driven strategy works.
      let signalCoverage: { key: string; filled: number; total: number }[] = [];
      if (marketStore && coin.toUpperCase() === "HYPE") {
        try {
          const { loadManifest } = await import("../market/manifest.js");
          const manifest   = loadManifest();
          const signalKeys = manifest.metrics
            .filter((m) => m.signalForScoring)
            .map((m) => m.key);
          const signalMap  = new Map<string, Array<{ capturedAt: number; value: number | null }>>();
          for (const key of signalKeys) {
            const series = marketStore.getMetricTimeSeries("HYPE", key);
            if (series.length > 0) signalMap.set(key, series);
          }
          signalCoverage = attachSignals(candles, signalMap);
        } catch { /* signal attachment is best-effort */ }
      }

      // Instantiate strategy; inject user params via Object.assign — TypeScript `private`
      // compiles to regular JS properties, so this correctly overrides defaults at runtime.
      const strategy = entry.factory();
      if (Object.keys(strategyParams).length > 0) Object.assign(strategy, strategyParams);

      // Merge defaults with user params so runConfig shows the full picture
      const paramDefaults = Object.fromEntries(entry.params.map((p) => [p.key, p.default]));
      const mergedParams  = { ...paramDefaults, ...strategyParams };

      // Precedence: strategy's own stopLossPct param wins over the general setting.
      const effectiveStopLossPct = resolveEffectiveStop(entry.params, mergedParams, stopLossPct);

      const result = runBacktest(strategy, candles, {
        initialEquity,
        positionSizeUsd: Math.round(initialEquity * (config.risk.riskPerTradePercent / config.risk.stopLossPercent)),
        stopLossPct:    effectiveStopLossPct,
        commissionPct: commissionPct / 100,   // convert % → fraction for engine
      });

      res.json({
        ...result,
        returnPct: initialEquity > 0 ? (result.totalPnl / initialEquity) * 100 : 0,
        signalCoverage,
        runConfig: {
          strategyId,
          strategyName:   entry.displayName,
          coin:           coin.toUpperCase(),
          interval,
          fetchedCandles: candles.length,
          rangeStart:     candles.length > 0 ? new Date(candles[0].timestamp).toISOString() : null,
          rangeEnd:       candles.length > 0 ? new Date(candles[candles.length - 1].timestamp).toISOString() : null,
          rangeDays:      candles.length > 1 ? Math.round((candles[candles.length - 1].timestamp - candles[0].timestamp) / 86_400_000) : 0,
          strategyParams: mergedParams,
          initialEquity,
          commissionPct,
          stopLossPct:    effectiveStopLossPct,
        },
      });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      console.error("[backtest/run]", error.message);
      res.status(500).json({ error: error.message });
    }
  });

  router.get("/learn", (_req, res) => {
    res.render("learn", {
      network:  config.exchange.network,
      coin:     config.exchange.coin,
      registry: STRATEGY_REGISTRY,
    });
  });

  router.get("/settings", (_req, res) => {
    const hlKey         = process.env.HL_PRIVATE_KEY ?? "";
    const hlMainnetKey  = process.env.HL_MAINNET_PRIVATE_KEY ?? "";
    const maskKey = (k: string) => k.length > 10
      ? `${k.slice(0, 6)}…${k.slice(-4)}`
      : k ? "***" : "";
    res.render("settings", {
      network:             config.exchange.network,
      coin:                config.exchange.coin,
      risk:                config.risk,
      hlKeyLoaded:         hlKey.length > 0,
      hlKeyMasked:         maskKey(hlKey),
      hlMainnetKeyLoaded:  hlMainnetKey.length > 0,
      hlMainnetKeyMasked:  maskKey(hlMainnetKey),
      dydxMnemonicLoaded:  !!(process.env.DYDX_TESTNET_MNEMONIC?.trim()),
    });
  });

  // ── Bot API ───────────────────────────────────────────────────────────────

  router.get("/api/bots", (_req, res) => {
    const raw = laneManager?.getBotStates() ?? [];
    const enriched = raw.map((b) => {
      const cached = fundingTopCache?.items.find((i) => i.coin === b.coin);
      return { ...b, fundingRate: cached?.currentRate ?? null };
    });
    res.json(enriched);
  });

  router.post("/api/bots/:id/pause", async (req, res) => {
    if (!laneManager) { res.status(503).json({ error: "Bot manager not initialised" }); return; }
    try {
      await laneManager.pauseBot(req.params.id);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post("/api/bots/:id/resume", async (req, res) => {
    if (!laneManager) { res.status(503).json({ error: "Bot manager not initialised" }); return; }
    try {
      await laneManager.resumeBot(req.params.id);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post("/api/bots/:id/retire", async (req, res) => {
    if (!laneManager) { res.status(503).json({ error: "Bot manager not initialised" }); return; }
    try {
      // Build WF snapshot from the cache — pass only if strategy matches
      const bots     = laneManager.getBotStates();
      const bot      = bots.find((b) => b.id === req.params.id);
      const wf       = logger.getWfCache();
      const wfSnap: WfSnapshot | undefined = (wf && bot && wf.strategyId === bot.strategyId)
        ? { strategyId: wf.strategyId, coin: wf.coin, meanOosSharpe: wf.meanOosSharpe,
            meanOosReturnPct: wf.meanOosReturnPct, pctBeatBH: wf.pctBeatBH, runAt: wf.runAt }
        : undefined;
      await laneManager.retireBot(req.params.id, wfSnap);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.delete("/api/bots/:id", async (req, res) => {
    if (!laneManager) { res.status(503).json({ error: "Bot manager not initialised" }); return; }
    try {
      await laneManager.deleteBot(req.params.id);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.delete("/api/bots/:id/history", (req, res) => {
    if (!laneManager) { res.status(503).json({ error: "Bot manager not initialised" }); return; }
    try {
      const result = laneManager.resetBotHistory(req.params.id);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post("/api/bots", async (req, res) => {
    if (!laneManager) { res.status(503).json({ error: "Bot manager not initialised" }); return; }
    try {
      const { strategyId, coin, timeframe, live, startingEquity } = req.body as {
        strategyId: string; coin: string; timeframe: string;
        live?: boolean; startingEquity?: number;
      };
      if (!strategyId || !coin || !timeframe) {
        res.status(400).json({ error: "strategyId, coin, and timeframe are required" });
        return;
      }
      const id = await laneManager.addBot({ strategyId, coin, timeframe, live, startingEquity });
      res.status(201).json({ ok: true, id });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      res.status(400).json({ error: error.message });
    }
  });

  router.post("/api/bots/config", async (req, res) => {
    if (!laneManager) {
      res.status(503).json({ error: "Bot manager not initialised" });
      return;
    }
    try {
      const body = req.body as { bots?: BotsFile["bots"] };
      if (!Array.isArray(body?.bots)) {
        res.status(400).json({ error: "bots array required" });
        return;
      }
      // Merge-only: keep bots added after the page loaded
      const currentBots  = laneManager.getBotsFile().bots;
      const submittedIds = new Set(body.bots.map((b) => b.id));
      const unseen       = currentBots.filter((b) => !submittedIds.has(b.id));
      await laneManager.applyConfig({ bots: [...body.bots, ...unseen] });
      res.json({ ok: true });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      res.status(400).json({ error: error.message });
    }
  });

  // ── Orphaned positions (on exchange but not claimed by any live bot) ──────

  router.get("/api/orphans", (_req, res) => {
    const orphans: OrphanedPosition[] = laneManager?.getOrphanedPositions() ?? [];
    res.json(orphans);
  });

  router.post("/api/orphans/:coin/close", async (req, res) => {
    if (!laneManager) { res.status(503).json({ error: "Bot manager not initialised" }); return; }
    try {
      await laneManager.closeOrphan(req.params.coin.toUpperCase());
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Toggle execution mode for a cross-venue bot (paper ↔ live)
  router.post("/api/bots/:id/mode", (req, res) => {
    if (!laneManager) { res.status(503).json({ error: "Bot manager not initialised" }); return; }
    const { mode } = req.body as { mode?: string };
    if (mode !== "paper" && mode !== "live") {
      res.status(400).json({ error: 'mode must be "paper" or "live"' });
      return;
    }
    try {
      laneManager.setBotMode(req.params.id, mode);
      res.json({ ok: true, mode });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Funding dashboard API ────────────────────────────────────────────────

  router.get("/api/funding/top", async (_req, res) => {
    try {
      const now = Date.now();
      if (!fundingTopCache || fundingTopCache.expiresAt <= now) {
        fundingTopCache = { items: await buildFundingTop(), expiresAt: now + 30_000 };
      }
      // nextFundingMs computed fresh per response so countdown is always accurate
      const nextFundingMs = Math.ceil((now + 1000) / 3_600_000) * 3_600_000 - now;
      res.json(
        fundingTopCache.items.map((item) => ({
          ...item,
          nextFundingMs,
          displayName: coinDisplayName(item.coin),
        })),
      );
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      console.error("[funding/top]", error.message);
      res.status(500).json({ error: error.message });
    }
  });

  router.get("/api/funding/history/:coin", async (req, res) => {
    try {
      const coin = req.params.coin.toUpperCase();
      res.json(await getCoinHistory(coin));
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      res.status(500).json({ error: error.message });
    }
  });

  // ── Market data API (stage 6: scoring, scorecard, bias, signals CSV) ────────
  if (marketStore) {
    router.use(createMarketRouter(marketStore));
  }

  // ── Market data snapshots (observe-only, read-only) ──────────────────────

  router.get("/api/snapshots", (req, res) => {
    if (!marketStore) {
      res.status(503).json({ error: "Market store not available" });
      return;
    }
    const symbol = typeof req.query.symbol === "string" ? req.query.symbol.toUpperCase() : "HYPE";
    const limit  = Math.min(parseInt(typeof req.query.limit === "string" ? req.query.limit : "50") || 50, 500);
    res.json(marketStore.getRecentSnapshots(symbol, limit));
  });

  router.get("/bots", (_req, res) => {
    const registry = STRATEGY_REGISTRY.filter(e => e.isCandleStrategy || e.id === "cross-venue-funding-basis");

    // Gate status per Market signal a directional strategy depends on —
    // same computation and same aggregation as the Signals scorecard's
    // Check column (src/market/signalStatus.ts is the one implementation
    // both pages read). Only strategies that declare signalKeys get an
    // entry; a strategy with none shows nothing on the Bots page rather
    // than guessing which signal(s) it depends on.
    const gateStatusBySignal: Record<string, ReturnType<typeof aggregateRowStatus>> = {};
    if (marketStore) {
      try {
        const signalKeys = [...new Set(registry.flatMap(e => e.signalKeys ?? []))];
        if (signalKeys.length > 0) {
          const cells   = buildScorecard(marketStore, "HYPE");
          const zCrit   = computeZCrit(cells);
          const manifest = loadManifest();
          const dirByKey = new Map(manifest.metrics.map(m => [m.key, m.dir ?? null]));
          for (const key of signalKeys) {
            const cellsForSignal = cells.filter(c => c.signal === key && SCORING_HORIZONS_H.includes(c.horizon_h as (typeof SCORING_HORIZONS_H)[number]));
            const exp = expectedSign(dirFamily(dirByKey.get(key)));
            gateStatusBySignal[key] = aggregateRowStatus(cellsForSignal, exp, zCrit);
          }
        }
      } catch { /* scoring unavailable — gate status left empty */ }
    }

    const liveLabel = liveModeLabel(config.exchange.network);
    res.render("bots", {
      liveLabel,
      liveDescription: liveModeDescription(liveLabel),
      network:  config.exchange.network,
      coin:     config.exchange.coin,
      // Signal strategies are included: shadow (paper-only) mode is now supported.
      // Live mode is blocked in addBot() for requiresSignals entries.
      registry,
      gateStatusBySignal,
    });
  });

  // ── Bot History (admin-only — 404 for anonymous visitors, zero trace) ────────

  router.get("/bot-history", (req, res) => {
    if (!res.locals.isAdmin) { res.status(404).end(); return; }
    res.render("bot-history", { network: config.exchange.network });
  });

  router.get("/api/bot-history", (_req, res) => {
    if (!res.locals.isAdmin) { res.status(404).json({ error: "Not found" }); return; }
    const bots = logger.getArchivedBots();
    res.json({ bots });
  });

  router.get("/api/bot-history/:id/trades", (req, res) => {
    if (!res.locals.isAdmin) { res.status(404).json({ error: "Not found" }); return; }
    const archived = logger.getArchivedBot(req.params.id);
    if (!archived) { res.status(404).json({ error: "Not found" }); return; }
    const { trades } = logger.getFilteredTrades({ botId: req.params.id, limit: 500 });
    res.json({ trades, archived });
  });

  // ── Swing Advisor (admin-only) ───────────────────────────────────────────────

  router.get("/swing-advisor", (req, res) => {
    if (!res.locals.isAdmin) { res.status(404).end(); return; }
    res.render("swing-advisor", { network: config.exchange.network });
  });

  router.get("/api/swing-advisor", (_req, res) => {
    if (!res.locals.isAdmin) { res.status(404).json({ error: "Not found" }); return; }
    if (!marketStore) { res.status(503).json({ error: "Market store not available" }); return; }
    const states = marketStore.getAllSwingCurrentStates();
    res.json({ states });
  });

  router.get("/api/swing-advisor/history", (req, res) => {
    if (!res.locals.isAdmin) { res.status(404).json({ error: "Not found" }); return; }
    if (!marketStore) { res.status(503).json({ error: "Market store not available" }); return; }
    const limit = Math.min(parseInt(typeof req.query.limit === "string" ? req.query.limit : "100") || 100, 500);
    const flips = marketStore.getSwingFlipLog(limit);
    res.json({ flips });
  });

  router.get("/builder", (_req, res) => {
    // Compute IC scores for Market Signal indicators from the live scorecard
    const icBySignal: Record<string, { ic: number | null; horizon_h: number; n: number }> = {};
    if (marketStore) {
      try {
        const cells = buildScorecard(marketStore, "HYPE");
        // Per signal: prefer 24h horizon; if no 24h, take the horizon with max |IC|
        for (const cell of cells) {
          const prev = icBySignal[cell.signal];
          const better = !prev
            || cell.horizon_h === 24
            || (prev.horizon_h !== 24 && Math.abs(cell.ic ?? 0) > Math.abs(prev.ic ?? 0));
          if (better) icBySignal[cell.signal] = { ic: cell.ic, horizon_h: cell.horizon_h, n: cell.n };
        }
      } catch { /* scoring unavailable — IC left empty */ }
    }

    res.render("builder", {
      network:    config.exchange.network,
      coin:       config.exchange.coin,
      registry:   STRATEGY_REGISTRY,
      indicators: INDICATOR_REGISTRY.map(m => {
        const sigKey = m.category === "Market Signal" ? m.id.replace("signal:", "") : null;
        const icData = sigKey ? (icBySignal[sigKey] ?? null) : null;
        return {
          id:           m.id,
          displayName:  m.displayName,
          category:     m.category,
          outputType:   m.outputType,
          outputKeys:   m.outputKeys,
          defaultParams: m.defaultParams,
          ic:           icData?.ic ?? null,
          ic_horizon_h: icData?.horizon_h ?? null,
          ic_n:         icData?.n ?? 0,
        };
      }),
    });
  });

  // ── Custom strategy API ───────────────────────────────────────────────────

  router.post("/api/strategies/custom", (req, res) => {
    try {
      const def = req.body as CustomStrategyDef;
      if (!def.id || !def.name) {
        res.status(400).json({ error: "id and name are required" });
        return;
      }
      // Ensure required fields have defaults
      def.isCustom        = true;
      def.entryLongRules  = def.entryLongRules  ?? [];
      def.entryShortRules = def.entryShortRules ?? [];
      def.exitRules       = def.exitRules        ?? [];
      // Auto-derive: any rule using a signal: indicator makes this backtest-only
      const allRules = [...def.entryLongRules, ...def.entryShortRules, ...def.exitRules];
      def.requiresSignals = allRules.some(r => r.indicatorId.startsWith("signal:"));
      def.entryLogic      = def.entryLogic       ?? "AND";
      def.exitLogic       = def.exitLogic        ?? "AND";
      def.stopLoss        = def.stopLoss         ?? 2;
      def.takeProfit      = def.takeProfit        ?? 0;

      saveCustomDef(def);

      // Register in the live registry so it appears immediately without restart
      const existing = STRATEGY_REGISTRY.findIndex(e => e.id === def.id);
      const entry    = customDefToRegistryEntry(def);
      if (existing >= 0) STRATEGY_REGISTRY[existing] = entry;
      else               STRATEGY_REGISTRY.push(entry);

      res.json({ ok: true, id: def.id });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.delete("/api/strategies/custom/:id", (req, res) => {
    try {
      deleteCustomDef(req.params.id);
      const idx = STRATEGY_REGISTRY.findIndex(e => e.id === req.params.id && e.isCustom);
      if (idx >= 0) STRATEGY_REGISTRY.splice(idx, 1);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get("/strategies", (_req, res) => {
    res.redirect(301, "/funding");
  });

  router.get("/funding", (_req, res) => {
    const strategyData = strategies.map((s) => ({
      name:  s.name,
      state: s.getState?.() ?? {},
    }));
    res.render("funding", {
      strategies: strategyData,
      coin:    config.exchange.coin,
      network: config.exchange.network,
    });
  });

  // ── JSON API ─────────────────────────────────────────────────────────────

  router.get("/api/candles", (req, res) => {
    const coinParam = typeof req.query.coin === "string" ? req.query.coin : coins[0];
    const candles   = state.candleHistory[coinParam] ?? [];

    if (candles.length === 0) {
      res.json({ candles: [], volume: [], rsi: [], markers: [], spread: [] });
      return;
    }

    const candleData = candles.map((c) => ({
      time:  Math.floor(c.timestamp / 1000),
      open:  c.open,
      high:  c.high,
      low:   c.low,
      close: c.close,
    }));

    const volumeData = candles.map((c) => ({
      time:  Math.floor(c.timestamp / 1000),
      value: c.volume,
      color: c.close >= c.open ? "rgba(63,185,80,0.5)" : "rgba(248,81,73,0.5)",
    }));

    // RSI(14) — first value aligns at candle index 14
    const closes = candles.map((c) => c.close);
    const rsiValues = RSI.calculate({ values: closes, period: 14 });
    const rsiData = rsiValues.map((value, i) => ({
      time: Math.floor(candles[i + 14].timestamp / 1000),
      value,
    }));

    // Spread line — align with candle timestamps
    const spreadData = (state.spreadHistory[coinParam] ?? []).map((s) => ({
      time:  Math.floor(s.t / 1000),
      value: s.value,
    }));

    // Signal markers snapped to nearest candle bar
    const candleTimes = candleData.map((c) => c.time);
    function snapToCandle(sigSecs: number): number {
      let best = candleTimes[0];
      for (const t of candleTimes) {
        if (t <= sigSecs) best = t;
        else break;
      }
      return best;
    }

    const events = logger.getEventLog(500);
    const markers = events
      .filter((e) => e.module === "strategy" && e.level === "info" && e.data)
      .flatMap((e) => {
        try {
          const sig = JSON.parse(e.data as string) as { side: string; timestamp: number; reason?: string; coin?: string; paper?: boolean };
          const timeSecs = snapToCandle(Math.floor(sig.timestamp / 1000));
          return [{
            time:     timeSecs,
            position: sig.side === "long" ? "belowBar" : "aboveBar",
            color:    sig.side === "long" ? "#3fb950" : "#f85149",
            shape:    sig.side === "long" ? "arrowUp" : "arrowDown",
            text:     sig.side === "long" ? "L" : "S",
            side:     sig.side,
            reason:   sig.reason ?? "",
            ts:       sig.timestamp,
            paper:    sig.paper ?? false,
          }];
        } catch {
          return [];
        }
      })
      .sort((a, b) => (a.time as number) - (b.time as number));

    res.json({ candles: candleData, volume: volumeData, rsi: rsiData, markers, spread: spreadData });
  });

  // ── On-demand candle endpoint (any perpetual coin, with short-TTL cache) ─────
  //
  // Unlike /api/candles (which reads the in-memory feed for configured coins),
  // this endpoint fetches from Hyperliquid on-demand for ANY coin in the
  // perpetuals universe and caches results for CANDLE_CACHE_TTL_MS to avoid
  // burst rate-limiting when the user switches coins rapidly.

  const CANDLE_CACHE_TTL_MS = 15_000; // 15 s

  interface DynCandleCache {
    data: ReturnType<typeof buildCandleResponse>;
    expiresAt: number;
  }
  const dynCandleCache = new Map<string, DynCandleCache>();

  // Hyperliquid universe cache (5 min) — avoids meta() round-trip on every request
  let hlUniverseCache: { names: string[]; expiresAt: number } | null = null;
  async function getHlUniverse(): Promise<string[]> {
    const now = Date.now();
    if (hlUniverseCache && hlUniverseCache.expiresAt > now) return hlUniverseCache.names;
    const infoClient = new InfoClient({ transport: new HttpTransport({ isTestnet: false }) });
    const { universe } = await infoClient.meta();
    hlUniverseCache = { names: universe.map((u) => u.name.toUpperCase()), expiresAt: now + 5 * 60_000 };
    return hlUniverseCache.names;
  }

  function buildCandleResponse(
    candleRaw: Array<{ t: number; o: string; h: string; l: string; c: string; v: string }>,
    coinParam:  string,
    spreadHist: Array<{ t: number; value: number }>,
    evts:       Array<{ module: string; level: string; data: string | null }>,
  ) {
    const candleData = candleRaw.map((c) => ({
      time:  Math.floor(c.t / 1000),
      open:  parseFloat(c.o),
      high:  parseFloat(c.h),
      low:   parseFloat(c.l),
      close: parseFloat(c.c),
    }));
    const volumeData = candleRaw.map((c) => ({
      time:  Math.floor(c.t / 1000),
      value: parseFloat(c.v),
      color: parseFloat(c.c) >= parseFloat(c.o) ? "rgba(63,185,80,0.5)" : "rgba(248,81,73,0.5)",
    }));
    const closes    = candleRaw.map((c) => parseFloat(c.c));
    const rsiValues = RSI.calculate({ values: closes, period: 14 });
    const rsiData   = rsiValues.map((value, i) => ({
      time:  Math.floor(candleRaw[i + 14].t / 1000),
      value,
    }));
    const spreadData = spreadHist.map((s) => ({ time: Math.floor(s.t / 1000), value: s.value }));
    const candleTimes = candleData.map((c) => c.time);
    function snapToCandle(secs: number) {
      let best = candleTimes[0];
      for (const t of candleTimes) { if (t <= secs) best = t; else break; }
      return best;
    }
    const markers = evts
      .filter((e) => e.module === "strategy" && e.level === "info" && e.data)
      .flatMap((e) => {
        try {
          const sig = JSON.parse(e.data as string) as { side: string; timestamp: number; reason?: string; coin?: string; paper?: boolean };
          const timeSecs = snapToCandle(Math.floor(sig.timestamp / 1000));
          return [{ time: timeSecs, position: sig.side === "long" ? "belowBar" : "aboveBar",
            color: sig.side === "long" ? "#3fb950" : "#f85149",
            shape: sig.side === "long" ? "arrowUp" : "arrowDown",
            text:  sig.side === "long" ? "L" : "S",
            side:  sig.side, reason: sig.reason ?? "", ts: sig.timestamp, paper: sig.paper ?? false }];
        } catch { return []; }
      })
      .sort((a, b) => (a.time as number) - (b.time as number));
    return { candles: candleData, volume: volumeData, rsi: rsiData, markers, spread: spreadData };
  }

  router.get("/api/candles/dynamic", async (req, res) => {
    const coin     = typeof req.query.coin     === "string" ? req.query.coin.toUpperCase().trim() : "";
    const interval = typeof req.query.interval === "string" ? req.query.interval : "1h";

    if (!coin)                    { res.status(400).json({ error: "coin param required" });              return; }
    if (!isValidInterval(interval)) { res.status(400).json({ error: `Unknown interval: ${interval}` }); return; }

    // Validate coin against live Hyperliquid universe
    let universe: string[];
    try { universe = await getHlUniverse(); }
    catch { universe = []; } // if meta() fails, skip validation and attempt fetch anyway

    if (universe.length > 0 && !isValidCoin(coin, universe)) {
      res.status(404).json({ error: `"${coin}" is not listed on Hyperliquid perpetuals` });
      return;
    }

    // Serve from cache if fresh
    const cacheKey = makeCacheKey(coin, interval);
    const cached = dynCandleCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      res.json(cached.data);
      return;
    }

    // Fetch from Hyperliquid
    try {
      const infoClient = new InfoClient({ transport: new HttpTransport({ isTestnet: false }) });
      const now        = Date.now();
      const tfMs: Record<string, number> = {
        "1m": 60_000, "3m": 180_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000,
        "1h": 3_600_000, "2h": 7_200_000, "4h": 14_400_000, "8h": 28_800_000,
        "12h": 43_200_000, "1d": 86_400_000,
      };
      const startTime  = now - 500 * (tfMs[interval] ?? 3_600_000);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const raw = await infoClient.candleSnapshot({ coin, interval: interval as any, startTime, endTime: now });

      if (!raw || raw.length === 0) {
        res.status(404).json({ error: `No candle data available for ${coin}/${interval}` });
        return;
      }

      const spread = state.spreadHistory[coin] ?? [];
      const events = logger.getEventLog(500);
      const data   = buildCandleResponse(raw, coin, spread, events);

      dynCandleCache.set(cacheKey, { data, expiresAt: Date.now() + CANDLE_CACHE_TTL_MS });
      res.json(data);
    } catch (e) {
      res.status(502).json({ error: `Failed to fetch candles: ${(e as Error).message}` });
    }
  });

  router.get("/api/status", (_req, res) => {
    const trades       = logger.getRecentTrades(1000);
    const primaryCoin  = coins[0];
    const pp           = state.lastPrices[primaryCoin] ?? { mid: 0, bid: 0, ask: 0 };
    const spread       = pp.ask - pp.bid;
    const spreadPct    = pp.bid > 0 ? (spread / pp.bid) * 100 : 0;
    res.json({
      price:       pp.mid,
      bid:         pp.bid,
      ask:         pp.ask,
      spread,
      spreadPct,
      prices:      state.lastPrices,
      lastUpdate:  state.lastUpdate,
      signalCount: state.signalCount,
      tradeCount:  trades.length,
      uptime:      formatUptime(process.uptime()),
      network:     config.exchange.network,
      coin:        primaryCoin,
      coins,
      strategy:    config.strategy.type,
      interval:    state.currentInterval,
    });
  });

  // ── Overview tile bundle ─────────────────────────────────────────────────────

  router.get("/api/overview", (_req, res) => {
    const bots      = laneManager?.getBotStates() ?? [];
    const running   = bots.filter((b) => b.status === "running" && b.live).length;
    const paper     = bots.filter((b) => b.status === "running" && !b.live).length;

    // Shadow bot = paper bot whose strategy requiresSignals
    const shadowBot = bots.find((b) => {
      if (b.live || b.status !== "running") return false;
      const entry = STRATEGY_REGISTRY.find((e) => e.id === b.strategyId);
      return entry?.requiresSignals === true;
    });

    // Portfolio P&L
    let sessionPnl = 0, allTimePnl = 0;
    for (const b of bots) {
      sessionPnl  += b.sessionPnl    ?? 0;
      allTimePnl  += b.realisedPnl   ?? 0;
    }

    // HYPE from funding matrix (free — already polled)
    let hypeHlRate:   number | null = null;
    let hypeDydxRate: number | null = null;
    let hypeSpread:   number | null = null;
    let hypeMarkPrice: number | null = null;
    const matrix = fundingMatrix?.getMatrix();
    if (matrix) {
      const hypeEntry = matrix.coins.find((c) => c.coin === "HYPE");
      if (hypeEntry) {
        hypeHlRate    = hypeEntry.rates.hyperliquid;
        hypeDydxRate  = hypeEntry.rates.dydx;
        hypeSpread    = hypeEntry.spread;
        hypeMarkPrice = hypeEntry.markPriceUsd;
      }
    }
    const xDefault = hypeHlRate !== null ? hypeHlRate / STRUCTURAL_DEFAULT_FUNDING_RATE : null;

    // HYPE price — funding matrix carries a real markPriceUsd per entry when HYPE is in its top-N-by-OI set
    const hypePrice = hypeMarkPrice
      ?? state.lastPrices["HYPE"]?.mid
      ?? (coins[0] === "HYPE" ? state.lastPrices[coins[0]]?.mid : null)
      ?? null;

    // Signal health from market store
    const signalHealth = marketStore?.getSignalHealth("HYPE") ?? { latestSnapshotAgeMs: null, warmSignalCount: 0 };

    // "Best Strategy" tile floor: a walk-forward run with non-positive OOS Sharpe
    // did not clear any bar, so it must not be named "best" — the tile should say
    // so plainly instead. wfCache still exists (and attemptedAt is set) so the
    // view can distinguish "ran but unprofitable" from "never run at all".
    const wfCache      = logger.getWfCache();
    const bestStrategy = wfCache && wfCache.meanOosSharpe > 0 ? wfCache : null;

    res.json({
      hype: { price: hypePrice, hlRate: hypeHlRate, dydxRate: hypeDydxRate, spread: hypeSpread, xDefault },
      bots: {
        running, paper, hasShadow: !!shadowBot,
        shadowStance:       shadowBot?.position?.side      ?? null,
        shadowSignalAgeMs:  shadowBot?.lastSignalCapturedAt
                              ? Date.now() - shadowBot.lastSignalCapturedAt : null,
      },
      portfolio: { sessionPnl, allTimePnl },
      bestStrategy,
      wfAttemptedAt: wfCache?.runAt ?? null,
      signalHealth,
    });
  });

  router.get("/api/events", (req, res) => {
    const raw    = logger.getEventLog(100);
    const levels = typeof req.query["level"]  === "string"
      ? new Set(req.query["level"].split(",").map((s) => s.trim()).filter(Boolean))
      : null;
    const mod    = typeof req.query["module"] === "string" ? req.query["module"].trim() : null;
    const events = raw.filter((e) => {
      if (levels && !levels.has(e.level)) return false;
      if (mod && e.module !== mod)        return false;
      return true;
    });
    res.json(events.slice(0, 50));
  });

  router.get("/api/funding-rate", (_req, res) => {
    const fr = strategies.find((s) => s.name === "funding-rate");
    if (!fr || !fr.getState) {
      res.json({ error: "Funding rate strategy not active" });
      return;
    }
    res.json(fr.getState());
  });

  router.get("/api/portfolio-risk", (_req, res) => {
    const stopFrac = config.risk.stopLossPercent / 100;
    const bots     = laneManager?.getBotStates() ?? [];
    // Sum dollar-at-risk for every live bot with an open position
    let openRiskUsd = 0;
    for (const b of bots) {
      if (!b.live || !b.position || b.position.side === "neutral") continue;
      openRiskUsd += b.position.size * b.position.entryPrice * stopFrac;
    }
    // Use the first live bot's equity as a proxy for account equity (best we can do client-side)
    const liveEquity = bots.find((b) => b.live)?.equity ?? 1_000;
    const openRiskPct = liveEquity > 0 ? (openRiskUsd / liveEquity) * 100 : 0;
    res.json({
      openRiskUsd:          parseFloat(openRiskUsd.toFixed(4)),
      openRiskPct:          parseFloat(openRiskPct.toFixed(2)),
      maxConcurrentRiskPct: config.risk.maxConcurrentRiskPercent,
      riskPerTradePct:      config.risk.riskPerTradePercent,
      stopLossPct:          config.risk.stopLossPercent,
      maxLeverage:          config.risk.maxLeverage,
    });
  });

  router.get("/api/dydx-funding", (_req, res) => {
    res.json(dydxPoller?.getState() ?? { rate: null, lastUpdated: null, error: "Poller not initialised" });
  });

  // dYdX perpetuals universe — used by the +Add Bot coin dropdown intersection filter.
  // Cached for 5 minutes since the list changes rarely.
  let dydxMarketsCache: { coins: string[]; expiresAt: number } | null = null;
  router.get("/api/dydx-markets", async (_req, res) => {
    try {
      const now = Date.now();
      if (!dydxMarketsCache || dydxMarketsCache.expiresAt <= now) {
        type MktResp = { markets?: Record<string, unknown> };
        const r = await fetch("https://indexer.v4testnet.dydx.exchange/v4/perpetualMarkets", {
          headers: { Accept: "application/json" },
          signal:  AbortSignal.timeout(8_000),
        });
        if (!r.ok) throw new Error(`dYdX HTTP ${r.status}`);
        const data = await r.json() as MktResp;
        const coins = Object.keys(data.markets ?? {})
          // Normalise "BTC-USD" → "BTC" so comparisons with HL universe are trivial
          .map((t) => t.replace(/-USD$/, ""))
          .filter(Boolean)
          .sort();
        dydxMarketsCache = { coins, expiresAt: now + 5 * 60_000 };
      }
      res.json(dydxMarketsCache.coins);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get("/api/balance", async (_req, res) => {
    const available = await laneManager?.getAvailableBalance() ?? null;
    res.json({ available });
  });

  router.get("/api/safety-status", async (_req, res) => {
    const { execSync } = await import("child_process");
    const { existsSync } = await import("fs");
    const checks: Array<{ name: string; status: "pass" | "fail" | "warn"; detail: string }> = [];

    // (a) .env exists and is NOT tracked by git
    const envPath = join(process.cwd(), ".env");
    const envExists = existsSync(envPath);
    let envNotTracked = false;
    try { envNotTracked = execSync("git ls-files .env", { encoding: "utf-8" }).trim() === ""; } catch { /* ok */ }
    checks.push({
      name:   ".env file exists and is gitignored",
      status: envExists && envNotTracked ? "pass" : "fail",
      detail: !envExists ? ".env file missing" : !envNotTracked ? ".env is tracked by git — DANGER" : "OK",
    });

    // (b) HL_MAINNET_PRIVATE_KEY is set and distinct from HL_PRIVATE_KEY
    const mainKey = process.env.HL_MAINNET_PRIVATE_KEY;
    const testKey = process.env.HL_PRIVATE_KEY;
    const mainKeyOk = !!mainKey && mainKey !== testKey && /^0x[0-9a-fA-F]{64}$/.test(mainKey);
    checks.push({
      name:   "Mainnet private key set and distinct from testnet key",
      status: mainKeyOk ? "pass" : "fail",
      detail: !mainKey ? "HL_MAINNET_PRIVATE_KEY not set" : mainKey === testKey ? "Keys are identical!" : !mainKeyOk ? "Invalid format" : "OK",
    });

    // (c) npm audit — no critical/high
    let auditStatus: "pass" | "fail" | "warn" = "warn";
    let auditDetail = "Could not run npm audit";
    try {
      execSync("npm audit --audit-level=high --json", { encoding: "utf-8" });
      auditStatus = "pass"; auditDetail = "No critical/high vulnerabilities";
    } catch (e: unknown) {
      const stdout = (e as { stdout?: string }).stdout ?? "";
      try {
        const r = JSON.parse(stdout) as { metadata?: { vulnerabilities?: { critical: number; high: number } } };
        const v = r.metadata?.vulnerabilities;
        if (v && (v.critical > 0 || v.high > 0)) {
          auditStatus = "fail"; auditDetail = `${v.critical} critical, ${v.high} high`;
        } else { auditStatus = "pass"; auditDetail = "No critical/high vulnerabilities"; }
      } catch { /* leave warn */ }
    }
    checks.push({ name: "No critical/high npm vulnerabilities", status: auditStatus, detail: auditDetail });

    // (d) position sizing uses percentage-based risk (not the deprecated fixed-dollar field)
    const riskPct = config.risk?.riskPerTradePercent;
    checks.push({
      name:   "Percentage-based position sizing configured",
      status: riskPct > 0 && riskPct <= 5 ? "pass" : "warn",
      detail: !riskPct ? "riskPerTradePercent not set" : riskPct > 5 ? `riskPerTradePercent=${riskPct}% is high for mainnet — consider ≤2%` : `${riskPct}% per trade`,
    });

    // (e) emergency-stop endpoint (not yet implemented)
    checks.push({
      name:   "Emergency-stop endpoint implemented",
      status: "fail",
      detail: "POST /api/emergency-stop not yet implemented",
    });

    res.json({
      allPass: checks.every((c) => c.status === "pass"),
      checks,
    });
  });

  router.get("/api/prices", (_req, res) => {
    res.json(state.lastPrices);
  });

  // ── Walk-forward backtesting ──────────────────────────────────────────────

  router.post("/api/backtest/walkforward", async (req, res) => {
    // Walk-forward grid-searches many param combos × expanding windows;
    // can take 30–120s for strategies with params. Extend the timeout
    // so nginx/Express don't kill the request.
    req.setTimeout(300_000);
    res.setTimeout(300_000);
    try {
      const {
        strategyId,
        coin,
        interval    = "1h",
        totalCandles = 2000,
        rangeDays,
        windows      = 5,
        optimiseBy   = "sharpeRatio",
        commissionPct = 0.05,     // 0.05%/side, matches live TAKER_FEE_PER_SIDE
        stopLossPct   = config.risk.stopLossPercent,
        initialEquity = 1000,
        strategyParams = {},
      } = req.body as {
        strategyId:      string;
        coin:            string;
        interval?:       string;
        totalCandles?:   number;
        rangeDays?:      number;
        windows?:        number;
        optimiseBy?:     string;
        commissionPct?:  number;
        stopLossPct?:    number;
        initialEquity?:  number;
        strategyParams?: Record<string, number>;
      };

      const entry = STRATEGY_REGISTRY.find(e => e.id === strategyId && e.isCandleStrategy && e.factory);
      if (!entry?.factory) { res.status(400).json({ error: `Unknown strategy: ${strategyId}` }); return; }

      let allCandles: Awaited<ReturnType<typeof fetchCandles>>;
      if (rangeDays && rangeDays > 0) {
        const endTime   = Date.now();
        const startTime = endTime - rangeDays * 86_400_000;
        allCandles = await fetchCandlesByRange(coin.toUpperCase(), interval, startTime, endTime);
      } else {
        const limit = Math.min(parseInt(String(totalCandles)) || 2000, 5000);
        allCandles = await fetchCandles(coin.toUpperCase(), interval, limit);
      }
      if (allCandles.length < windows * 10) {
        res.status(400).json({ error: "Not enough candles for the requested number of windows" });
        return;
      }

      // Attach Market signals ONCE to the full candle array BEFORE slicing into IS/OOS.
      // Slicing preserves object references, so signal data on each candle survives into
      // every window segment and warmup prepend without re-attachment.
      let wfSignalCoverage: { key: string; filled: number; total: number }[] = [];
      if (marketStore && coin.toUpperCase() === "HYPE") {
        try {
          const { loadManifest } = await import("../market/manifest.js");
          const manifest   = loadManifest();
          const signalKeys = manifest.metrics
            .filter((m) => m.signalForScoring)
            .map((m) => m.key);
          const signalMap  = new Map<string, Array<{ capturedAt: number; value: number | null }>>();
          for (const key of signalKeys) {
            const series = marketStore.getMetricTimeSeries("HYPE", key);
            if (series.length > 0) signalMap.set(key, series);
          }
          wfSignalCoverage = attachSignals(allCandles, signalMap);
        } catch { /* signal attachment is best-effort */ }
      }

      const nWin    = Math.min(Math.max(parseInt(String(windows)) || 5, 2), 10);
      const segSize = Math.floor(allCandles.length / nWin);
      // Base opts without stopLossPct — resolved per run via resolveEffectiveStop.
      const baseOpts = { initialEquity, positionSizeUsd: Math.round(initialEquity * (config.risk.riskPerTradePercent / config.risk.stopLossPercent)), commissionPct: commissionPct / 100 };
      const grid     = generateParamGrid(entry.params, 50, strategyParams);

      const windowResults: object[] = [];
      const stitchedEquity: { time: number; equity: number }[] = [];
      let prevEndEquity = initialEquity;

      // Warmup bars prepended to OOS so indicator buffers are primed.
      // Without this, strategies with large MIN_CANDLES (e.g. TrendFollow=201)
      // produce zero trades on short OOS segments.
      const WARMUP_BARS = 250;

      for (let i = 1; i < nWin; i++) {
        const isSamples  = allCandles.slice(0, i * segSize);
        const oosStart   = i * segSize;
        const oosEnd     = (i + 1) * segSize;
        const rawOos     = allCandles.slice(oosStart, oosEnd);
        if (rawOos.length === 0) break;

        // Prepend warmup from IS tail so indicators are primed for OOS
        const warmupStart = Math.max(0, oosStart - WARMUP_BARS);
        const warmup      = allCandles.slice(warmupStart, oosStart);
        const oosSamples  = [...warmup, ...rawOos];
        const warmupLen   = warmup.length;

        // Grid-search on IS window; resolve effective stop per combination
        let bestParams: Record<string, number> = grid[0] ?? {};
        let bestMetric = -Infinity;
        let bestISResult: ReturnType<typeof runBacktest> | null = null;

        for (const params of grid) {
          const s = entry.factory!();
          if (Object.keys(params).length > 0) Object.assign(s, params);
          const effectiveStop = resolveEffectiveStop(entry.params, params, stopLossPct);
          const r = runBacktest(s, isSamples, { ...baseOpts, stopLossPct: effectiveStop });
          const m = (r as unknown as Record<string, number>)[optimiseBy] ?? 0;
          if (m > bestMetric) { bestMetric = m; bestParams = params; bestISResult = r; }
        }

        // OOS with best params (warmup-prefixed so indicators are hot)
        const oosStrat = entry.factory!();
        if (Object.keys(bestParams).length > 0) Object.assign(oosStrat, bestParams);
        const effectiveOosStop = resolveEffectiveStop(entry.params, bestParams, stopLossPct);
        const fullOosResult = runBacktest(oosStrat, oosSamples, { ...baseOpts, stopLossPct: effectiveOosStop });

        // Extract OOS-only metrics: trades and equity from after the warmup period
        const oosOnlyTrades = fullOosResult.trades.filter(t => t.entryTime >= rawOos[0].timestamp);
        const oosOnlyPnl    = oosOnlyTrades.reduce((s, t) => s + t.pnl, 0);
        const oosResult = {
          ...fullOosResult,
          totalPnl:    oosOnlyPnl,
          tradeCount:  oosOnlyTrades.length,
          trades:      oosOnlyTrades,
          equityCurve: fullOosResult.equityCurve.filter(p => p.time >= rawOos[0].timestamp),
          // Recompute win rate and Sharpe on OOS-only trades
          winRate:     oosOnlyTrades.length > 0 ? oosOnlyTrades.filter(t => t.pnl > 0).length / oosOnlyTrades.length : 0,
          sharpeRatio: computeOosSharpe(oosOnlyTrades),
        };

        function computeOosSharpe(trades: typeof oosOnlyTrades): number {
          if (trades.length < 2) return 0;
          const returns = trades.map(t => t.pnl / (t.entryPrice * t.size));
          const mean    = returns.reduce((s, r) => s + r, 0) / returns.length;
          const variance = returns.reduce((s, r) => s + (r - mean) ** 2, 0) / returns.length;
          const std     = Math.sqrt(variance);
          return std > 1e-10 ? (mean / std) * Math.sqrt(returns.length) : 0;
        }
        const oosReturn = initialEquity > 0 ? (oosResult.totalPnl / initialEquity) * 100 : 0;
        const isReturn  = initialEquity > 0 && bestISResult ? (bestISResult.totalPnl / initialEquity) * 100 : 0;

        // Stitch OOS equity curve (continuous from previous window end)
        const stitched = oosResult.equityCurve.map(p => ({
          time:   p.time,
          equity: prevEndEquity + (p.equity - initialEquity),
        }));
        if (stitched.length > 0) {
          stitchedEquity.push(...stitched);
          prevEndEquity = stitched[stitched.length - 1].equity;
        }

        // B&H for this OOS segment (rawOos = actual OOS without warmup)
        const bhOos = rawOos.length > 1
          ? (rawOos[rawOos.length - 1].close - rawOos[0].close) / rawOos[0].close * 100
          : 0;

        // Per-window signal coverage: count candles that have at least one signal key.
        // Signals are attached to objects in allCandles, so sliced arrays share the same
        // references — no re-attachment needed.
        const countFilled = (arr: typeof allCandles) =>
          arr.filter(c => c.signals !== undefined && Object.keys(c.signals).length > 0).length;
        const winSignalCoverage = {
          isFilled:  countFilled(isSamples),
          isTotal:   isSamples.length,
          oosFilled: countFilled(rawOos),
          oosTotal:  rawOos.length,
        };

        windowResults.push({
          window:     i,
          isStart:    isSamples[0]?.timestamp,
          isEnd:      isSamples[isSamples.length - 1]?.timestamp,
          isCandles:  isSamples.length,
          oosStart:   rawOos[0]?.timestamp,
          oosEnd:     rawOos[rawOos.length - 1]?.timestamp,
          oosCandles: rawOos.length,
          bestParams,
          isMetrics:  { sharpeRatio: bestISResult?.sharpeRatio ?? 0, returnPct: isReturn, tradeCount: bestISResult?.tradeCount ?? 0 },
          oosMetrics: { sharpeRatio: oosResult.sharpeRatio, returnPct: oosReturn, tradeCount: oosResult.tradeCount },
          bhOosReturnPct: bhOos,
          beatsBH:    oosReturn > bhOos,
          signalCoverage: winSignalCoverage,
        });
      }

      const wr = windowResults as Array<{
        isMetrics: { sharpeRatio: number };
        oosMetrics: { sharpeRatio: number; returnPct: number };
        bhOosReturnPct: number;
        beatsBH: boolean;
      }>;
      const meanIsSharpe     = wr.reduce((s, r) => s + r.isMetrics.sharpeRatio,  0) / wr.length;
      const meanOosSharpe    = wr.reduce((s, r) => s + r.oosMetrics.sharpeRatio, 0) / wr.length;
      const meanOosReturnPct = wr.reduce((s, r) => s + r.oosMetrics.returnPct,   0) / wr.length;
      const pctBeatBH        = wr.filter(r => r.beatsBH).length / wr.length * 100;
      const curveFit         = meanIsSharpe > 0 && meanOosSharpe < meanIsSharpe * 0.5;

      res.json({
        windows: windowResults,
        aggregate: { meanIsSharpe, meanOosSharpe, pctBeatBH, curveFitWarning: curveFit },
        stitchedEquity,
        signalCoverage: wfSignalCoverage,
        runConfig: {
          strategyId, strategyName: entry.displayName, coin, interval,
          totalCandles: allCandles.length, windows: nWin, optimiseBy, initialEquity,
          rangeStart: allCandles.length > 0 ? new Date(allCandles[0].timestamp).toISOString() : null,
          rangeEnd:   allCandles.length > 0 ? new Date(allCandles[allCandles.length - 1].timestamp).toISOString() : null,
          rangeDays:  allCandles.length > 1 ? Math.round((allCandles[allCandles.length - 1].timestamp - allCandles[0].timestamp) / 86_400_000) : 0,
        },
      });
      // Cache for the overview tile — persisted in bot.db, survives restarts
      const wfCacheEntry: WfCache = {
        strategyId, strategyName: entry.displayName, coin: coin.toUpperCase(),
        meanOosSharpe, meanOosReturnPct, pctBeatBH, runAt: Date.now(),
      };
      logger.saveWfCache(wfCacheEntry);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      console.error("[backtest/walkforward]", error.message);
      res.status(500).json({ error: error.message });
    }
  });

  router.get("/api/backtest/funding", async (req, res) => {
    try {
      const interval  = (typeof req.query.interval === "string" ? req.query.interval : null) ?? "1h";
      const limit     = Math.min(parseInt(typeof req.query.limit === "string" ? req.query.limit : "1000") || 1000, 2000);
      const coin      = coins[0];
      const intervalMs = BACKTEST_INTERVAL_MS[interval] ?? 60_000;
      const endTime   = Date.now();
      const startTime = endTime - limit * intervalMs;

      const records = await fetchFundingHistory(coin, startTime, endTime);
      if (records.length === 0) {
        res.status(400).json({ error: "No funding history returned from exchange" });
        return;
      }

      const result = runFundingBasisBacktest(records);
      res.json({ ...result, coin, interval, limit, fetchedPeriods: records.length });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      console.error("[backtest/funding] API error:", error.message);
      res.status(500).json({ error: error.message });
    }
  });

  router.get("/api/backtest", async (req, res) => {
    try {
      const interval = (typeof req.query.interval === "string" ? req.query.interval : null) ?? "1h";
      const limit    = Math.min(parseInt(typeof req.query.limit === "string" ? req.query.limit : "1000") || 1000, 2000);
      const coin     = coins[0];

      const candles = await fetchCandles(coin, interval, limit);
      if (candles.length === 0) {
        res.status(400).json({ error: "No candle data returned from exchange" });
        return;
      }

      const btInitialEquity = 1000;
      const btOptions = {
        initialEquity:   btInitialEquity,
        positionSizeUsd: Math.round(btInitialEquity * (config.risk.riskPerTradePercent / config.risk.stopLossPercent)),
        stopLossPct:     config.risk.stopLossPercent,
      };

      const strategies = CANDLE_STRATEGIES.map((e) => e.factory());
      const results = strategies.map((s) => ({
        name: s.name,
        ...runBacktest(s, candles, btOptions),
      }));

      // Primary result spread at top level for backward compatibility
      const primary = results[0];
      res.json({ ...primary, results, interval, limit, coin, fetchedCandles: candles.length });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      console.error("[backtest] API error:", error.message);
      res.status(500).json({ error: error.message });
    }
  });

  router.get("/api/orderbook", (req, res) => {
    const coinParam = typeof req.query.coin === "string" ? req.query.coin : coins[0];
    res.json(state.orderbooks[coinParam] ?? { coin: coinParam, timestamp: 0, bids: [], asks: [] });
  });

  router.get("/api/pnl", (_req, res) => {
    const position = executor?.getPosition() ?? null;
    const realisedPnl = logger.getSumPnl();
    res.json({
      position,
      unrealisedPnl: position?.unrealisedPnl ?? null,
      unrealisedPnlPercent: position?.unrealisedPnlPercent ?? null,
      realisedPnl,
      equityHistory: state.equityHistory,
    });
  });

  router.post("/api/interval", async (req, res) => {
    const { interval } = req.body as { interval?: string };
    if (!interval) {
      res.status(400).json({ error: "interval required" });
      return;
    }
    if (!feed) {
      res.status(503).json({ error: "Feed not available" });
      return;
    }

    // Clear chart history — will be repopulated via bus events from changeInterval
    for (const c of coins) {
      state.candleHistory[c] = [];
      state.spreadHistory[c] = [];
    }

    await feed.changeInterval(interval);
    state.currentInterval = feed.getInterval();

    res.json({ ok: true, interval: state.currentInterval });
  });

  // ── Funding matrix (all venues × all coins) ──────────────────────────────────

  router.get("/api/funding-matrix", (_req, res) => {
    if (!fundingMatrix) {
      res.status(503).json({ error: "Funding matrix poller not initialised" });
      return;
    }
    res.json(fundingMatrix.getMatrix());
  });

  // ── Equity history ────────────────────────────────────────────────────────────

  router.get("/api/equity-history", (req, res) => {
    const rangeMs = parseRangeParam(req.query["range"] as string | undefined, 24 * 3_600_000);
    res.json(logger.getEquityHistory(rangeMs));
  });

  // ── Funding-rate history for a single coin ────────────────────────────────────

  router.get("/api/funding-history", (req, res) => {
    const coin = (req.query["coin"] as string | undefined)?.toUpperCase();
    if (!coin) { res.status(400).json({ error: "coin query param required" }); return; }
    const rangeMs = parseRangeParam(req.query["range"] as string | undefined, 24 * 3_600_000);
    // Alignment happens server-side using the single tested implementation in
    // chart-utils.ts — the browser receives pre-aligned [{ ts, hl, dydx, spread }]
    // rows and no longer needs its own copy of the join logic.
    const raw     = logger.getFundingHistory(coin, rangeMs);
    res.json(alignFundingRows(raw));
  });

  // ── Per-bot realised + unrealised P&L ────────────────────────────────────────

  router.get("/api/bot-pnl", (_req, res) => {
    const bots = laneManager?.getBotStates() ?? [];
    let totalRealized   = 0;
    let totalUnrealized = 0;
    const botPnl = bots.map((b) => {
      totalRealized   += b.sessionPnl    ?? 0;
      totalUnrealized += b.unrealisedPnl ?? 0;
      return {
        id:            b.id,
        strategyId:    b.strategyId,
        coin:          b.coin,
        timeframe:     b.timeframe,
        status:        b.status,
        realizedPnl:   b.sessionPnl    ?? 0,
        unrealizedPnl: b.unrealisedPnl ?? 0,
        totalPnl:      (b.sessionPnl ?? 0) + (b.unrealisedPnl ?? 0),
        tradeCount:    b.tradeCount,
        equity:        b.equity,
      };
    });
    res.json({
      bots: botPnl,
      totals: {
        realizedPnl:   totalRealized,
        unrealizedPnl: totalUnrealized,
        totalPnl:      totalRealized + totalUnrealized,
      },
    });
  });

  // ── Research pillar ──────────────────────────────────────────────────────

  router.get("/research", (req, res) => {
    const tag = typeof req.query.tag === "string" ? req.query.tag : undefined;
    const entries = logger.getResearchTimeline(tag);
    const tags    = logger.getResearchTags();
    res.render("research", { entries, tags, activeTag: tag ?? null });
  });

  router.get("/research/:slug", (req, res) => {
    const entry = logger.getResearchBySlug(req.params.slug);
    if (!entry) { res.status(404).end(); return; }
    const supersedes    = entry.supersedes_id != null ? logger.getResearchById(entry.supersedes_id) : null;
    const supersededBy  = logger.getResearchSupersededBy(entry.id);
    const bodyHtml      = entry.kind === "essay" && entry.body ? renderMarkdown(entry.body) : null;
    res.render("research-entry", { entry, supersedes, supersededBy, bodyHtml });
  });

  router.post("/research", (req, res) => {
    try {
      const b = req.body as Record<string, string | undefined>;
      const kind = b.kind === "essay" ? "essay" : "log";

      const slug = (b.slug ?? "").trim();
      if (!slug || !/^[a-z0-9-]+$/.test(slug)) {
        res.status(400).json({ error: "slug must be lowercase letters, digits, hyphens" });
        return;
      }
      if (!b.title?.trim()) {
        res.status(400).json({ error: "title is required" });
        return;
      }
      if (!b.entry_date?.trim()) {
        res.status(400).json({ error: "entry_date is required" });
        return;
      }

      const entry = logger.insertResearchEntry({
        entry_date:   b.entry_date.trim(),
        created_at:   Date.now(),
        kind,
        title:        b.title.trim(),
        slug,
        question:     b.question?.trim() || null,
        method:       b.method?.trim()   || null,
        result:       b.result?.trim()   || null,
        verdict:      b.verdict?.trim()  || null,
        in_plain_terms: b.in_plain_terms?.trim() || null,
        consequence:  b.consequence?.trim() || null,
        body:         b.body?.trim()     || null,
        supersedes_id: b.supersedes_id ? parseInt(b.supersedes_id, 10) : null,
        tags:         b.tags?.trim()     || null,
      });

      if (req.headers.accept?.includes("application/json")) {
        res.json({ ok: true, id: entry.id, slug: entry.slug });
      } else {
        res.redirect(`/research/${entry.slug}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("UNIQUE constraint failed: research_entries.slug")) {
        res.status(409).json({ error: "A research entry with that slug already exists" });
        return;
      }
      res.status(500).json({ error: msg });
    }
  });

  return router;
}

// ── Inline markdown renderer (no external dependencies) ──────────────────────
// Handles: headings, bold, italic, inline code, fenced code blocks, unordered lists,
// ordered lists, blockquotes, horizontal rules, paragraphs, and line breaks.
function renderMarkdown(md: string): string {
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
     .replace(/"/g, "&quot;");

  const inlineEsc = (s: string): string =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
     .replace(/"/g, "&quot;");

  const inline = (s: string): string => {
    // inline code first (avoid re-processing its content)
    s = s.replace(/`([^`]+)`/g, (_, c) => `<code>${esc(c)}</code>`);
    s = s.replace(/\*\*([^*]+)\*\*/g, (_, c) => `<strong>${inlineEsc(c)}</strong>`);
    s = s.replace(/\*([^*]+)\*/g, (_, c) => `<em>${inlineEsc(c)}</em>`);
    s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, text, href) =>
      `<a href="${esc(href)}" target="_blank" rel="noopener">${inlineEsc(text)}</a>`);
    return s;
  };

  const lines = md.split("\n");
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // Fenced code block
    if (/^```/.test(line)) {
      const lang = line.slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i]!)) {
        codeLines.push(esc(lines[i]!));
        i++;
      }
      i++; // consume closing ```
      const cls = lang ? ` class="language-${esc(lang)}"` : "";
      out.push(`<pre><code${cls}>${codeLines.join("\n")}</code></pre>`);
      continue;
    }

    // Headings
    const hm = /^(#{1,6})\s+(.*)/.exec(line);
    if (hm) { out.push(`<h${hm[1]!.length}>${inline(inlineEsc(hm[2]!))}</h${hm[1]!.length}>`); i++; continue; }

    // Horizontal rule
    if (/^(?:---|\*\*\*|___)\s*$/.test(line)) { out.push("<hr>"); i++; continue; }

    // Blockquote
    if (/^>/.test(line)) {
      const bqLines: string[] = [];
      while (i < lines.length && /^>/.test(lines[i]!)) {
        bqLines.push(lines[i]!.replace(/^>\s?/, ""));
        i++;
      }
      out.push(`<blockquote>${renderMarkdown(bqLines.join("\n"))}</blockquote>`);
      continue;
    }

    // Unordered list
    if (/^[-*]\s/.test(line)) {
      out.push("<ul>");
      while (i < lines.length && /^[-*]\s/.test(lines[i]!)) {
        out.push(`<li>${inline(inlineEsc(lines[i]!.replace(/^[-*]\s/, "")))}</li>`);
        i++;
      }
      out.push("</ul>");
      continue;
    }

    // Ordered list
    if (/^\d+\.\s/.test(line)) {
      out.push("<ol>");
      while (i < lines.length && /^\d+\.\s/.test(lines[i]!)) {
        out.push(`<li>${inline(inlineEsc(lines[i]!.replace(/^\d+\.\s/, "")))}</li>`);
        i++;
      }
      out.push("</ol>");
      continue;
    }

    // Blank line — paragraph break
    if (/^\s*$/.test(line)) { i++; continue; }

    // Paragraph: collect until blank line or block-level element
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      !/^\s*$/.test(lines[i]!) &&
      !/^#{1,6}\s/.test(lines[i]!) &&
      !/^```/.test(lines[i]!) &&
      !/^[-*]\s/.test(lines[i]!) &&
      !/^\d+\.\s/.test(lines[i]!) &&
      !/^>/.test(lines[i]!) &&
      !/^(?:---|\*\*\*|___)\s*$/.test(lines[i]!)
    ) {
      paraLines.push(lines[i]!);
      i++;
    }
    if (paraLines.length > 0) {
      out.push(`<p>${inline(inlineEsc(paraLines.join("<br>")))}</p>`);
    }
  }

  return out.join("\n");
}

/** Parse a range string like "24h", "7d", "30d" into milliseconds. */
function parseRangeParam(raw: string | undefined, defaultMs: number): number {
  if (!raw) return defaultMs;
  const match = /^(\d+)(h|d|w)$/.exec(raw.trim());
  if (!match) return defaultMs;
  const n = parseInt(match[1], 10);
  const unit = match[2];
  if (unit === "h") return n * 3_600_000;
  if (unit === "d") return n * 86_400_000;
  if (unit === "w") return n * 7 * 86_400_000;
  return defaultMs;
}
