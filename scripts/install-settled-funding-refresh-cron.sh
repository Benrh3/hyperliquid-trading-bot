#!/usr/bin/env bash
# install-settled-funding-refresh-cron.sh — add the hourly settled_funding
# refresh to the user's crontab.
#
# Why this exists: CrossVenueFundingBasis's accrual reads settled_funding
# exclusively (see the 2026-12 predicted-vs-settled fix). Before this,
# scripts/refresh-settled-funding.ts was never scheduled anywhere — no PM2
# entry, no cron line — so settled_funding just froze at whatever someone
# last ran by hand (it was found ~30h stale on first check). Without this
# cron job, a cross-venue bot's accrual — and the "settled through" display
# — simply stalls, silently, the same way the predicted-rate bug was
# silent.
#
# Run once per deployment directory (testnet AND live, if both run
# cross-venue bots):
#   cd ~/hyperliquid-trading-bot && bash scripts/install-settled-funding-refresh-cron.sh
#   cd ~/hyperliquid-trading-bot-live && bash scripts/install-settled-funding-refresh-cron.sh

set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$REPO_DIR/scripts/refresh-settled-funding.ts"
LOG="$REPO_DIR/logs/refresh-settled-funding.log"
CRON_LINE="7 * * * * cd $REPO_DIR && npx tsx $SCRIPT >> $LOG 2>&1"

mkdir -p "$REPO_DIR/logs"

# Check if already installed for this directory specifically — two
# deployments (testnet, live) both install this script and must each get
# their own line, keyed by the absolute path so they don't collide.
if crontab -l 2>/dev/null | grep -qF "$SCRIPT"; then
  echo "[cron] refresh-settled-funding.ts already scheduled for $REPO_DIR — skipping"
  crontab -l | grep -F "$SCRIPT"
  exit 0
fi

(crontab -l 2>/dev/null; echo "$CRON_LINE") | crontab -
echo "[cron] Installed: hourly settled_funding refresh at :07 past the hour"
echo "  $CRON_LINE"
echo ""
echo "What it does:"
echo "  Incrementally fetches new settled funding rows for HYPE and BTC,"
echo "  on both Hyperliquid and dYdX, and reports a gap audit. See"
echo "  scripts/refresh-settled-funding.ts for details."
echo ""
echo "Test manually: cd $REPO_DIR && npx tsx scripts/refresh-settled-funding.ts"
