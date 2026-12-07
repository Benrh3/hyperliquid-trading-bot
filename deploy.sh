#!/usr/bin/env bash
# deploy.sh — pull latest, build, restart pm2.
# Exits immediately on any failure; never prints "Deployed." unless every step
# succeeded, including an explicit post-restart check that the target process
# actually came up online — pm2's own exit code is not trusted alone.
#
# Runtime config files (config/bots.json, config/custom-strategies.json) are
# git-ignored so that changes made at runtime never dirty the tracked tree.
# git pull therefore never touches them — your live bot configuration is safe.
# On a fresh clone, index.ts copies *.json.example → *.json automatically.
#
# Target app (testnet vs live) is derived from this script's OWN directory —
# never from an HL_ENV the caller has to remember to set. Running this from
# ~/hyperliquid-trading-bot-live without HL_ENV=live used to silently restart
# testnet's process instead and still print success; that footgun is gone.
#
# The restart is a full `pm2 delete` + `pm2 start ecosystem.config.cjs`, not a
# plain `pm2 restart <name>` — pm2 restart reuses whatever process spec is
# already stored (including max_memory_restart and env), so it does NOT pick
# up changes to this file. delete+start forces a fresh read. `pm2 save`
# afterward persists that spec to pm2's dump — without it, pm2 resurrecting
# from a stale dump (e.g. after a host reboot) silently reverts to the old
# config. Both steps are required for a config change to actually stick;
# this bit us once already (the Dec 2026 snapshot-poller memory-cap fix was
# applied to the running process but never persisted, and reverted).

set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
if [[ "$(basename "$REPO_DIR")" == *-live ]]; then
  export HL_ENV=live
  APP_NAME="hl-trading-bot-live"
else
  unset HL_ENV
  APP_NAME="hl-trading-bot"
fi

# ── 1. Pull latest changes (fast-forward only) ───────────────────────────────
echo "[deploy] Pulling latest changes..."

# Detect modifications to TRACKED files only.
# git-ignored files (bots.json, .env, *.db …) are intentionally excluded;
# they live on the server and must not block deploys.
if ! git diff --quiet || ! git diff --cached --quiet; then
  echo ""
  echo "[deploy] ERROR: Working tree has uncommitted changes to tracked files."
  echo "         Stash or reset them before deploying:"
  echo ""
  echo "             git stash          # to save and restore later"
  echo "             git checkout -- .  # to discard all local changes"
  echo ""
  exit 1
fi

# --ff-only refuses to auto-merge; it fails if the pull would require a merge commit
if ! git pull --ff-only; then
  echo ""
  echo "[deploy] ERROR: git pull --ff-only failed."
  echo "         This usually means the local branch has diverged from origin."
  echo "         Resolve the divergence manually, then re-run deploy.sh:"
  echo ""
  echo "             git fetch origin"
  echo "             git log --oneline HEAD..origin/main  # see what's incoming"
  echo "             git reset --hard origin/main         # discard local commits"
  echo ""
  exit 1
fi

# ── 2. Install dependencies ───────────────────────────────────────────────────
# Must include devDependencies: TypeScript type packages (@types/*) are dev deps
# but are required at compile time. --omit=dev is only safe when deploying a
# pre-built artifact; here we build on the deploy machine, so all deps are needed.
echo "[deploy] Installing dependencies..."
npm ci

# ── 3. Build TypeScript ───────────────────────────────────────────────────────
echo "[deploy] Building..."
npm run build

# ── 4. Restart pm2 (delete + start from the config file, not a plain restart) ─
echo "[deploy] Restarting pm2 process ($APP_NAME)..."

# Tolerated: first-ever deploy on a fresh server, where the process doesn't
# exist yet. Anything else below this point is not tolerated.
pm2 delete "$APP_NAME" 2>/dev/null || true

if ! pm2 start ecosystem.config.cjs --only "$APP_NAME"; then
  echo ""
  echo "[deploy] ERROR: pm2 start failed for $APP_NAME — see output above."
  exit 1
fi

# ── 5. Verify it actually came up — pm2's exit code alone is not enough ──────
sleep 2
STATUS=$(pm2 jlist | node -e '
  const apps = JSON.parse(require("fs").readFileSync(0, "utf8"));
  const app = apps.find((a) => a.name === process.argv[1]);
  process.stdout.write(app ? app.pm2_env.status : "not-found");
' "$APP_NAME")

if [ "$STATUS" != "online" ]; then
  echo ""
  echo "[deploy] ERROR: $APP_NAME is not online after restart (status: $STATUS)."
  echo "         This deploy did NOT complete successfully — the dump was not"
  echo "         saved. Investigate with: pm2 describe $APP_NAME"
  exit 1
fi

# ── 6. Persist the new process spec ──────────────────────────────────────────
# Without this, pm2 resurrecting from a stale dump (reboot, pm2 kill) reverts
# to whatever spec was last saved — silently undoing this deploy's config.
echo "[deploy] Saving pm2 process list..."
pm2 save

echo ""
echo "[deploy] Deployed successfully ($APP_NAME online, pm2 state saved)."
