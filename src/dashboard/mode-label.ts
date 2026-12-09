/**
 * Label for an executionMode of "live" on the Bots page.
 *
 * "LIVE" reads as real money, so it is only used on mainnet. On any other
 * network (testnet, or anything unrecognised) the label is "TESTNET".
 */
export function liveModeLabel(network: string | undefined | null): "LIVE" | "TESTNET" {
  return network === "mainnet" ? "LIVE" : "TESTNET";
}

/** Description line shown under a live-mode cross-venue bot. */
export function liveModeDescription(label: "LIVE" | "TESTNET"): string {
  return label === "LIVE"
    ? "LIVE — real orders on HL & dYdX."
    : "TESTNET — test orders on HL & dYdX testnet; no real funds.";
}
