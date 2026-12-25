#!/usr/bin/env bash
# check-engine.sh http     the dashboard against the real API, Sync and Pages runtime (about 1 minute of tests)
# check-engine.sh refresh  the owner call across the real five-minute media-access lifetime (about 5 minutes of waiting)
# check-engine.sh board    board and screen annotation proofs in real local calls, without a proof API key
# The Gate runs them as three lanes so a pull request waits only for the ones its inputs select.
set -euo pipefail
cd "$(dirname "$0")/../../../.."
proof="${1:-}"
build_sync() {
  # A Hex download can fail for a moment, so a failed fetch is retried a bounded number of times.
  local delay
  for delay in 10 30 0; do
    (cd apps/sync && MIX_ENV=dev mix deps.get) && break
    ((delay)) || return 1
    echo "mix deps.get failed; retrying in ${delay}s" >&2
    sleep "$delay"
  done
  (cd apps/sync && MIX_ENV=dev mix compile)
}
# The builds share no files, so they run side by side. The Go builds fill the build cache that real-engine.sh links from.
builds=()
pnpm exec turbo run build --filter=@q9labsai/chalk-client... &
builds+=("$!")
build_sync &
builds+=("$!")
(cd apps/api && GOFLAGS=-buildvcs=false go build -o /dev/null ./cmd) &
builds+=("$!")
(cd features/media/sfu && GOFLAGS=-buildvcs=false go build -o /dev/null ./cmd/sfu) &
builds+=("$!")
for build in "${builds[@]}"; do
  wait "$build" || { status="$?"; kill "${builds[@]}" 2>/dev/null || true; wait; exit "$status"; }
done
case "$proof" in
  http)
    # The HTTP proof has no Sync consumer to release SFU seats on End.
    # Leave room for both owner Episodes, the knock Episode, and recent placements.
    export SFU_PACKET_BUDGET=48000
    bash apps/web/tests/dashboard/real-engine.sh
    ;;
  refresh)
    # Six consecutive ports; remote-slot-env.sh moves the block into the slot's own range.
    refresh_port=${CHALK_DASHBOARD_REFRESH_PORT_BASE:-18180}
    export CHALK_DASHBOARD_API_PORT=$refresh_port CHALK_DASHBOARD_VENDOR_PORT=$((refresh_port + 1))
    export CHALK_DASHBOARD_BRIDGE_PORT=$((refresh_port + 2))
    export CHALK_DASHBOARD_SFU_PORT=$((refresh_port + 5))
    export CHALK_JOIN_WEB_PORT=$((refresh_port + 3)) CHALK_JOIN_SYNC_PORT=$((refresh_port + 4))
    export DASHBOARD_ENGINE_ARTIFACT_SUFFIX=-refresh DASHBOARD_ENGINE_DEADLINE_SECONDS=600
    # Placement counts recent starts for 30 seconds, even after End releases their sessions.
    # Budget for 60 sequential fixture Episodes at 3,480 packets/s each plus the live browser tabs.
    export SFU_PACKET_BUDGET=250000
    bash apps/web/tests/dashboard/real-engine.sh node apps/web/tests/dashboard/owner-refresh.mjs
    ;;
  board)
    # The web engine and the fixture browser each need their own Chromium.
    node scripts/ensure-playwright-browsers.mjs sdk chromium
    node scripts/ensure-playwright-browsers.mjs engine chromium
    export DASHBOARD_ENGINE_DEADLINE_SECONDS=360
    bash apps/web/tests/dashboard/real-engine.sh node scripts/web-proof/board-local.mjs
    ;;
  *)
    echo "usage: check-engine.sh http|refresh|board" >&2
    exit 2
    ;;
esac
