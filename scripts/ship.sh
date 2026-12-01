#!/usr/bin/env bash
# ship.sh — test, build, commit, push, deploy, verify in one command.
# Usage: ./scripts/ship.sh "commit message"
#
# Fail modes handled:
#   - shows staged diff before committing; requires explicit y to continue
#   - aborts if tests or build fail
#   - detects untracked-file collision on server and names the offending files
#   - verifies local HEAD, origin/main, and server HEAD all match after deploy
set -euo pipefail

if [[ $# -eq 0 || -z "${1:-}" ]]; then
  echo "Usage: $0 \"commit message\""
  exit 1
fi

MSG="$1"
SERVER="root@149.248.53.3"
REPO="~/hyperliquid-trading-bot"
STEP=0

cleanup() {
  local rc=$?
  if [[ $rc -ne 0 && $STEP -gt 0 ]]; then
    echo ""
    echo "FAILED AT STEP $STEP"
  fi
}
trap cleanup EXIT

# ── 1. Stage and confirm ──────────────────────────────────────────────────────
STEP=1
echo "── 1. Stage + confirm ───────────────────────────────────────────────────"
git add -A
echo ""
git status
echo ""
read -r -p "Proceed with commit? [y/N] " yn
case "$yn" in
  [yY]) ;;
  *) echo "Aborted."; STEP=0; exit 0 ;;
esac

# ── 2. Test + build ───────────────────────────────────────────────────────────
STEP=2
echo ""
echo "── 2. Test + build ──────────────────────────────────────────────────────"
npm test
npm run build

# ── 3. Commit + push ──────────────────────────────────────────────────────────
STEP=3
echo ""
echo "── 3. Commit + push ─────────────────────────────────────────────────────"
git commit -m "$MSG"
git push

# ── 4. Deploy ─────────────────────────────────────────────────────────────────
STEP=4
echo ""
echo "── 4. Deploy ────────────────────────────────────────────────────────────"
set +e
DEPLOY_OUT=$(ssh "$SERVER" "cd $REPO && ./deploy.sh" 2>&1)
DEPLOY_RC=$?
set -e
echo "$DEPLOY_OUT"
if [[ $DEPLOY_RC -ne 0 ]]; then
  if echo "$DEPLOY_OUT" | grep -q "untracked working tree files would be overwritten"; then
    echo ""
    echo "[ship] Collision: untracked files on the server block the pull."
    echo "[ship] Remove or stash these on the server before retrying:"
    echo "$DEPLOY_OUT" | awk '
      /untracked working tree files would be overwritten/ { p=1; next }
      p && /^(Aborting|Please move|$)/                   { exit }
      p                                                   { gsub(/^\t/, "  "); print }
    '
  fi
  exit 1
fi

# ── 5. Verify ─────────────────────────────────────────────────────────────────
STEP=5
echo ""
echo "── 5. Verify ────────────────────────────────────────────────────────────"
LOCAL_HEAD=$(git rev-parse HEAD)
git fetch --quiet
ORIGIN_HEAD=$(git rev-parse origin/main)
SERVER_HEAD=$(ssh "$SERVER" "git -C $REPO rev-parse HEAD")

printf "  local   HEAD  %s\n" "$LOCAL_HEAD"
printf "  origin/main   %s\n" "$ORIGIN_HEAD"
printf "  server  HEAD  %s\n" "$SERVER_HEAD"

if [[ "$LOCAL_HEAD" != "$ORIGIN_HEAD" || "$LOCAL_HEAD" != "$SERVER_HEAD" ]]; then
  echo ""
  echo "[ship] HEADs diverge — something did not land correctly."
  exit 1
fi

STEP=0
echo ""
echo "SHIPPED $LOCAL_HEAD"
