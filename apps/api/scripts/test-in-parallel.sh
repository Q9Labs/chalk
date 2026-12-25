#!/usr/bin/env bash
# Runs every API test. The PostgreSQL package holds most of the time, and its tests wait on the database one after another, so it
# runs as one process per database copy while the other packages run beside it. Without copies (see
# scripts/gates/with-postgres.sh) this is a plain `go test ./...`.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=scripts/gates/postgres-copy.sh
source ../../scripts/gates/postgres-copy.sh

copies="${CHALK_GATE_POSTGRES_COPIES:-0}"
if ((copies < 2)); then exec go test -vet=off ./...; fi

directory=internal/adapters/postgres
package="$(go list "./${directory}")"
work="$(mktemp -d "${TMPDIR:-/tmp}/chalk-api-tests.XXXXXX")"
pids=()
cleanup() {
  if ((${#pids[@]} > 0)); then
    kill "${pids[@]}" 2>/dev/null || true
    wait "${pids[@]}" 2>/dev/null || true
  fi
  rm -f "${work}/postgres.test" "${work}"/part-*
  rmdir "${work}"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

others=()
while IFS= read -r candidate; do
  if [[ "${candidate}" != "${package}" ]]; then others+=("${candidate}"); fi
done < <(go list ./...)
go test -vet=off "${others[@]}" &
pids+=("$!")

go test -c -vet=off -o "${work}/postgres.test" "./${directory}"
# Dealt out like cards, so a new test always lands in one part.
(cd "${directory}" && "${work}/postgres.test" -test.list .) | grep -E '^(Test|Example|Fuzz)' |
  awk -v parts="${copies}" -v prefix="${work}/part-" '{ print > (prefix ((NR - 1) % parts + 1)) }'

run_part() {
  local part="$1" names expected finished started="${SECONDS}"
  local log="${work}/part-${part}.log"
  names="$(paste -sd '|' "${work}/part-${part}")"
  expected="$(grep -c . "${work}/part-${part}")"
  use_postgres_copy "${part}"
  if ! (cd "${directory}" && exec "${work}/postgres.test" -test.v -test.timeout=10m -test.count=1 -test.run "^(${names})\$") > "${log}" 2>&1; then
    printf 'FAIL PostgreSQL tests, part %s\n' "${part}"
    cat "${log}"
    return 1
  fi
  finished="$(grep -cE '^--- (PASS|SKIP): ' "${log}")"
  if ((finished != expected)); then
    printf 'FAIL PostgreSQL tests, part %s: %s tests planned, %s finished\n' "${part}" "${expected}" "${finished}"
    return 1
  fi
  printf 'ok   PostgreSQL tests, part %s: %s tests in %ss\n' "${part}" "${finished}" "$((SECONDS - started))"
}
for ((part = 1; part <= copies; part++)); do
  run_part "${part}" &
  pids+=("$!")
done

status=0
for pid in "${pids[@]}"; do wait "${pid}" || status=1; done
pids=()
exit "${status}"
