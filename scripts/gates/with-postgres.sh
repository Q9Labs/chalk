#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=scripts/gates/postgres-image.sh
source "$(dirname "${BASH_SOURCE[0]}")/postgres-image.sh"

if (($# == 0)); then
  echo "with-postgres.sh requires at least one gate command" >&2
  exit 2
fi

command_mode=0
api_gate_db_lane=0
if [[ "$1" == "--api-gate-db-lane" ]]; then
  api_gate_db_lane=1
  shift
  if (($# == 0)); then
    echo "with-postgres.sh --api-gate-db-lane requires -- and a command" >&2
    exit 2
  fi
  if [[ "$1" != "--" ]]; then
    echo "with-postgres.sh --api-gate-db-lane requires -- and a command" >&2
    exit 2
  fi
fi
if [[ "$1" == "--" ]]; then
  command_mode=1
  shift
  if (($# == 0)); then
    echo "with-postgres.sh -- requires a command" >&2
    exit 2
  fi
fi

# Service suites can leave fixtures behind; each gate needs its own database. Each gate waits on timers and
# sockets more than on CPU, so they run side by side. One owned child holds every gate in a single process
# group, so a stop reaches all of them and the usual grace and KILL escalation apply.
if ((command_mode == 0 && $# > 1)); then
  # shellcheck source=scripts/gates/owned-command.sh
  source "$(dirname "$0")/owned-command.sh"
  # Each gate's own wrapper bounds its stop and cleanup, so this one waits longer before it uses KILL.
  owned_grace=$((owned_grace + 5))
  trap stop_owned EXIT
  # Background jobs of a non-interactive shell ignore INT, so the launcher forwards either signal as TERM.
  launcher=$(cat <<'LAUNCHER'
pids=()
trap 'kill -TERM "${pids[@]}" 2>/dev/null; wait; exit 143' INT TERM
for gate in "${@:2}"; do
  label="${gate#apps/}"
  bash "$1" "$gate" </dev/null > >(sed -u "s|^|[${label%%/*}] |") 2>&1 &
  pids+=("$!")
done
status=0
for pid in "${pids[@]}"; do wait "$pid" || status=$?; done
exit "$status"
LAUNCHER
  )
  run_owned bash -c "${launcher}" _ "${BASH_SOURCE[0]}" "$@"
  exit 0
fi

repository_root="$(cd "$(dirname "$0")/../.." && pwd)"
suffix="$(date -u +%Y%m%dT%H%M%SZ)-$$"
backend=""
docker_bin=""
container=""
native_root=""
native_pg_bin=""
# shellcheck source=scripts/gates/owned-command.sh
source "$(dirname "$0")/owned-command.sh"

docker_binary() {
  local candidate
  if command -v docker >/dev/null 2>&1; then
    candidate="$(command -v docker)"
  elif [[ -x /Users/macmini/.orbstack/bin/docker ]]; then
    candidate="/Users/macmini/.orbstack/bin/docker"
  else
    return 1
  fi

  "${candidate}" info >/dev/null 2>&1 || return 1
  printf '%s\n' "${candidate}"
}

native_pg18_bin() {
  local candidates=(
    "${CHALK_SYNC_PG18_BIN:-}"
    "/opt/homebrew/opt/postgresql@18/bin"
    "/usr/local/opt/postgresql@18/bin"
  )

  for candidate in "${candidates[@]}"; do
    if [[ -x "${candidate}/postgres" ]] &&
       [[ "$("${candidate}/pg_config" --version)" == PostgreSQL\ 18.* ]]; then
      printf '%s\n' "${candidate}"
      return 0
    fi
  done

  return 1
}

available_port() {
  ruby -rsocket -e \
    'server = TCPServer.new("127.0.0.1", 0); puts server.addr[1]; server.close'
}

cleanup() {
  stop_owned
  if [[ "${backend}" == "docker" ]]; then
    "${docker_bin}" rm -f --volumes "${container}" >/dev/null 2>&1 || true
  elif [[ "${backend}" == "native" ]]; then
    if [[ -n "${native_root}" && "$(basename "${native_root}")" == chalk-gate-postgres.* ]]; then
      "${native_pg_bin}/pg_ctl" \
        -D "${native_root}/data" \
        -m immediate \
        stop >/dev/null 2>&1 || true
      rm -rf "${native_root}"
    fi
  fi
}
trap cleanup EXIT

postgres_ready() {
  # The container shell expands /proc state.
  # shellcheck disable=SC2016
  "${docker_bin}" exec "${container}" sh -c 'test "$(cat /proc/1/comm)" = postgres' >/dev/null 2>&1 &&
    "${docker_bin}" exec "${container}" \
      psql -U postgres -d chalk_gate -v ON_ERROR_STOP=1 -Atqc 'select 1' >/dev/null 2>&1
}

start_docker_postgres() {
  container="chalk-gate-postgres-${suffix}"
  pull_postgres_image "${docker_bin}"
  "${docker_bin}" run \
    --name "${container}" \
    -e POSTGRES_DB=chalk_gate \
    -e POSTGRES_USER=postgres \
    -e POSTGRES_PASSWORD=postgres \
    -p 127.0.0.1::5432 \
    -d "${postgres_image}" >/dev/null

  for _ in {1..60}; do
    if postgres_ready; then
      break
    fi
    sleep 0.5
  done

  if ! postgres_ready; then
    echo "Gate PostgreSQL service did not become ready" >&2
    "${docker_bin}" logs "${container}" >&2 || true
    exit 1
  fi

  local port
  port="$("${docker_bin}" port "${container}" 5432/tcp | awk -F: 'END {print $NF}')"
  if [[ ! "${port}" =~ ^[0-9]+$ ]]; then
    echo "Could not resolve the gate PostgreSQL port" >&2
    exit 1
  fi

  export_database_url "${port}"
}

start_native_postgres() {
  native_root="$(mktemp -d "${TMPDIR:-/tmp}/chalk-gate-postgres.XXXXXX")"
  local port
  port="$(available_port)"

  "${native_pg_bin}/initdb" -D "${native_root}/data" -A trust -U postgres >/dev/null
  "${native_pg_bin}/pg_ctl" \
    -D "${native_root}/data" \
    -l "${native_root}/postgres.log" \
    -o "-h 127.0.0.1 -p ${port}" \
    -w \
    start >/dev/null
  "${native_pg_bin}/createdb" -h 127.0.0.1 -p "${port}" -U postgres chalk_gate
  export_database_url "${port}"
}

# CHALK_GATE_POSTGRES_COPIES=3 also makes chalk_gate_1 to chalk_gate_3, each a copy of the migrated database, so a suite can run
# as three processes at once. postgres-copy.sh points a process at one of them.
create_database_copies() {
  local port="$1" index statement
  local copies="${CHALK_GATE_POSTGRES_COPIES:-0}"
  if [[ ! "${copies}" =~ ^[0-9]$ ]]; then
    echo "CHALK_GATE_POSTGRES_COPIES must be a number from 0 to 9" >&2
    exit 2
  fi
  for ((index = 1; index <= copies; index++)); do
    statement="create database chalk_gate_${index} template chalk_gate"
    if [[ "${backend}" == "docker" ]]; then
      "${docker_bin}" exec "${container}" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -qc "${statement}"
    else
      "${native_pg_bin}/psql" -h 127.0.0.1 -p "${port}" -U postgres -d postgres -v ON_ERROR_STOP=1 -qc "${statement}"
    fi
  done
}

export_database_url() {
  local port="$1"
  local database_url
  database_url="postgres://postgres:postgres@127.0.0.1:${port}/chalk_gate?sslmode=disable"

  if [[ -n "${CHALK_GATE_POSTGRES_MIGRATION_TARGET:-}" ]]; then
    if [[ ! "${CHALK_GATE_POSTGRES_MIGRATION_TARGET}" =~ ^[0-9]+$ ]]; then
      echo "CHALK_GATE_POSTGRES_MIGRATION_TARGET must be a numeric Goose version" >&2
      exit 2
    fi
    (cd "${repository_root}/apps/api" && go tool goose -dir db/migrations postgres "${database_url}" up-to "${CHALK_GATE_POSTGRES_MIGRATION_TARGET}")
  else
    (cd "${repository_root}/apps/api" && go tool goose -dir db/migrations postgres "${database_url}" up)
  fi

  create_database_copies "${port}"

  export CHALK_API_ENV=local
  export CHALK_GATE_POSTGRES_READY=1
  export CHALK_DATABASE_URL="${database_url}"
  export CHALK_CHAT_ATTACHMENT_TEST_DATABASE_URL="${database_url}"
  export CHALK_PROVIDER_BRIDGE_E2E_DATABASE_URL="${database_url}"
  export CHALK_PUBLIC_INVITES_TEST_DATABASE_URL="${database_url}"
  export CHALK_SPACE_LIFECYCLE_TEST_DATABASE_URL="${database_url}"
  export CHALK_STATUS_TEST_DATABASE_URL="${database_url}"
  export CHALK_SYNC_OVERHAUL_TEST_DATABASE_URL="${database_url}"
  export CHALK_SYNC_TEST_DATABASE_URL="${database_url}"
  export CHALK_TENANT_ONBOARDING_TEST_DATABASE_URL="${database_url}"
  export CHALK_TELEMETRY_TEST_DATABASE_URL="${database_url}"
  export CHALK_WEBHOOK_TEST_DATABASE_URL="${database_url}"
  export CHALK_WHITEBOARD_TEST_DATABASE_URL="${database_url}"
}

if docker_bin="$(docker_binary)"; then
  backend="docker"
  start_docker_postgres
elif native_pg_bin="$(native_pg18_bin)"; then
  backend="native"
  start_native_postgres
else
  echo "Docker or PostgreSQL 18 binaries are required for the isolated gate database" >&2
  exit 127
fi

cd "${repository_root}"
if ((command_mode == 1)); then
  if ((api_gate_db_lane == 1)); then
    export CHALK_GATE_POSTGRES_CALLBACK=1
  fi
  run_owned "$@"
else
  for gate in "$@"; do
    run_owned "${gate}"
  done
fi
