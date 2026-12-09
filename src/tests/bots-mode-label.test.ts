import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { liveModeLabel, liveModeDescription } from "../dashboard/mode-label.js";

// ejs ships no types and the repo does not depend on @types/ejs.
const ejs = createRequire(import.meta.url)("ejs") as {
  renderFile(path: string, data: Record<string, unknown>): Promise<string>;
};

describe("liveModeLabel", () => {
  it("is LIVE only on mainnet", () => {
    expect(liveModeLabel("mainnet")).toBe("LIVE");
  });
  it("is TESTNET on testnet and for anything unrecognised", () => {
    expect(liveModeLabel("testnet")).toBe("TESTNET");
    expect(liveModeLabel(undefined)).toBe("TESTNET");
    expect(liveModeLabel(null)).toBe("TESTNET");
    expect(liveModeLabel("")).toBe("TESTNET");
  });
  it("description never claims real funds on testnet", () => {
    expect(liveModeDescription("TESTNET")).toMatch(/no real funds/i);
    expect(liveModeDescription("TESTNET")).not.toMatch(/^LIVE/);
    expect(liveModeDescription("LIVE")).toMatch(/real orders/i);
  });
});

describe("bots.ejs injects the label", () => {
  const viewPath = new URL("../dashboard/views/bots.ejs", import.meta.url).pathname;
  async function render(network: "testnet" | "mainnet") {
    const liveLabel = liveModeLabel(network);
    return ejs.renderFile(viewPath, {
      network, coin: "HYPE", registry: [], gateStatusBySignal: {}, isAdmin: false,
      currentPath: "/bots", pillar: "trading",
      liveLabel, liveDescription: liveModeDescription(liveLabel),
    });
  }
  it("testnet instance: LIVE_LABEL is TESTNET", async () => {
    const html = await render("testnet");
    expect(html).toContain('var LIVE_LABEL = "TESTNET";');
    expect(html).not.toContain('var LIVE_LABEL = "LIVE";');
  });
  it("mainnet instance: LIVE_LABEL stays LIVE", async () => {
    const html = await render("mainnet");
    expect(html).toContain('var LIVE_LABEL = "LIVE";');
  });
  it("no hard-coded LIVE badge text remains in the bot cards", async () => {
    const html = await render("testnet");
    expect(html).not.toMatch(/bc2-live">LIVE</);
    expect(html).not.toMatch(/Switch to LIVE'/);
  });
});
