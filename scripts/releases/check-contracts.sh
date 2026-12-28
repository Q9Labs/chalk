#!/usr/bin/env bash
set -uo pipefail
cd "$(dirname "$0")/../.."
mode="${1:---all}"
case "$mode" in --plan|--rest|--all) ;; *) echo 'usage: check-contracts.sh [--plan|--rest|--all]' >&2; exit 2 ;; esac

logs="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/chalk-release-contracts"
mkdir -p "$logs"
rm -f "$logs"/*.status
failed=0
names=()

# check <name> <command...> starts the check in the background and returns at once. settle waits for every check started since
# the last settle and prints each result in the order it started, with its own time, so the slowest check shows in the log.
check() {
  local name="$1"
  shift
  names+=("$name")
  (
    start=$SECONDS
    if "$@" >"$logs/$name.log" 2>&1; then verdict=PASS; else verdict=FAIL; fi
    printf '%s %s\n' "$verdict" "$((SECONDS - start))" >"$logs/$name.status"
  ) &
}

settle() {
  wait
  local name verdict seconds
  for name in "${names[@]}"; do
    read -r verdict seconds <"$logs/$name.status" || { verdict=FAIL; seconds=0; }
    if [[ "$verdict" == PASS ]]; then
      printf 'PASS %s (%ss)\n' "$name" "$seconds"
    else
      printf 'FAIL %s (%ss; log: %s/%s.log)\n' "$name" "$seconds" "$logs" "$name"
      tail -n 35 "$logs/$name.log"
      failed=1
    fi
  done
  names=()
}

if [[ "$mode" == --all ]]; then
  export TARGET_SHA="${TARGET_SHA-$(git rev-parse HEAD)}"
fi

controller=infrastructure/managed-episode/scripts/test-deployment-controller
plan_checks() {
  check release-source scripts/releases/check-source.sh
  check dispatcher-release-tests python3 -m unittest discover -s scripts/recorder -p 'test_dispatcher*.py'
  check chalk-sfu-promotion-tests python3 -m unittest discover -s scripts/releases -p 'test_*.py'
  if [[ "${MANAGED_ENVIRONMENT:-nightly}" == nightly ]]; then
    check dispatcher-configuration python3 scripts/releases/media.py check_configuration --environment nightly
  fi
  # The controller's groups run side by side: `restore` already runs the healthy and rollback groups, and these eleven cover
  # everything `--group all` runs, so the slowest group (about 100 seconds) replaces one run of about 345.
  for group in validation adoption inputs restore recording source-reuse ssm-contract image-cleanup committed-history adoption-pressure handover; do
    check "controller-$group" "$controller" --group "$group"
  done
  check managed-media-runtime bash infrastructure/managed-episode/scripts/test-validate-media-runtime
  check direct-sync-proxy infrastructure/managed-episode/direct-sync/test-direct-sync-proxy
}

# The install has to finish before the checks that use node_modules; everything else is independent.
rest_checks() {
  check dispatcher-tests pnpm --dir apps/transcription-dispatcher test
  check dispatcher-contract scripts/transcription-dispatcher/validate-contract.sh
  check image-shell bash -c 'for path in infrastructure/recorder/images/{cpu,capture}/*.sh; do bash -n "$path" || exit; done'
  check infrastructure-registry pnpm infra check
  check infrastructure-tests pnpm --dir infrastructure test
  check infrastructure-types pnpm --dir infrastructure check-types
  check workflow-lint actionlint
}

if [[ "$mode" != --rest ]]; then plan_checks; fi
if [[ "$mode" == --plan ]]; then settle; exit "$failed"; fi
check workspace-dependencies env CI=true pnpm install --frozen-lockfile
settle
rest_checks
settle
printf 'Release contract logs: %s\n' "$logs"
exit "$failed"
