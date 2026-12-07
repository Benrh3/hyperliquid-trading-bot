import { describe, it, expect } from "vitest";
import { Logger } from "../logger.js";

/**
 * Regression guard for the Trades page bug where NET P&L (an unbounded
 * SUM over the whole filtered set) and the CUMULATIVE column (a client-side
 * sum over only the loaded/paginated page) could disagree. With rows sorted
 * newest-first, the top row's `cumulative` must always equal the filtered
 * total reported by getTradeStats for the same filters — across every
 * Status-filter value, not just the default.
 */
describe("trades: header total vs top-row cumulative", () => {
  function seed(): Logger {
    const logger = new Logger(":memory:");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const db = (logger as any).db;
    const insert = db.prepare(
      "INSERT INTO trades (order_id, coin, side, size, price, pnl, strategy, success, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    // Successful, closed trades (pnl set)
    insert.run("ok-1", "HYPE", "long",  1, 10, 5.00,  "confluence", 1, "2026-01-01T00:00:00Z");
    insert.run("ok-2", "HYPE", "short", 1, 11, -2.00, "confluence", 1, "2026-01-01T01:00:00Z");
    insert.run("ok-3", "HYPE", "long",  1, 12, 3.50,  "confluence", 1, "2026-01-01T02:00:00Z");
    // Failed order — never executed, no pnl
    insert.run("fail-1", "HYPE", "long", 0, 12, null, "confluence", 0, "2026-01-01T01:30:00Z");
    // Successful but still open — pnl not yet realised
    insert.run("open-1", "HYPE", "long", 1, 13, null, "confluence", 1, "2026-01-01T03:00:00Z");
    return logger;
  }

  it("agrees under the default Status filter (OK only, success=1)", () => {
    const logger = seed();
    const stats  = logger.getTradeStats({ success: 1 });
    const { trades } = logger.getFilteredTradesWithCumulative({ success: 1, limit: 200 });
    expect(trades[0].cumulative).toBeCloseTo(stats.netPnl);
    expect(stats.netPnl).toBeCloseTo(6.5); // 5.00 - 2.00 + 3.50
  });

  it("agrees under 'All (incl. failed)' — success filter not applied", () => {
    const logger = seed();
    const stats  = logger.getTradeStats({});
    const { trades } = logger.getFilteredTradesWithCumulative({ limit: 200 });
    expect(trades[0].cumulative).toBeCloseTo(stats.netPnl);
    expect(stats.netPnl).toBeCloseTo(6.5); // failed/open rows still contribute 0
  });

  it("agrees under 'Failed only' (success=0) — both read zero", () => {
    const logger = seed();
    const stats  = logger.getTradeStats({ success: 0 });
    const { trades } = logger.getFilteredTradesWithCumulative({ success: 0, limit: 200 });
    expect(trades[0].cumulative).toBeCloseTo(stats.netPnl);
    expect(stats.netPnl).toBe(0);
  });

  it("agrees when the page size is smaller than the filtered set", () => {
    const logger = seed();
    const stats = logger.getTradeStats({ success: 1 });
    // limit=1 forces only the single newest row onto the "page" — it must
    // still carry the FULL filtered total, not just its own pnl.
    const { trades } = logger.getFilteredTradesWithCumulative({ success: 1, limit: 1 });
    expect(trades).toHaveLength(1);
    expect(trades[0].cumulative).toBeCloseTo(stats.netPnl);
  });
});
