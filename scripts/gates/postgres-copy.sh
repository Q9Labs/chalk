# shellcheck shell=bash
# Sourced by a suite that runs as several processes at once. with-postgres.sh makes chalk_gate_1 to chalk_gate_N, each a copy of
# the migrated gate database, when CHALK_GATE_POSTGRES_COPIES is N. use_postgres_copy 2 points this shell at chalk_gate_2, so the
# processes never see each other's rows.
use_postgres_copy() {
  local index="$1" name original="${CHALK_DATABASE_URL}"
  if [[ "${original}" != */chalk_gate\?* ]]; then
    echo "use_postgres_copy needs the gate database that with-postgres.sh starts" >&2
    return 2
  fi
  # Every suite reads its own variable, and with-postgres.sh gives them all the same address.
  for name in $(compgen -e); do
    if [[ "${!name}" == "${original}" ]]; then export "${name}=${original%%/chalk_gate\?*}/chalk_gate_${index}?${original#*/chalk_gate\?}"; fi
  done
}
