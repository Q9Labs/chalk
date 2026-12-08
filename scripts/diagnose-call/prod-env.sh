#!/bin/sh
# Runs a command with production read credentials that the 1Password CLI injects into its environment, so no value is printed or put
# on a command line. The env file holds op:// references, not values, and lives outside the repo so every checkout and worktree
# shares it. docs/diagnose.md says what goes in it.
set -eu
env_file=${CHALK_DIAGNOSE_ENV:-${XDG_CONFIG_HOME:-$HOME/.config}/chalk/diagnose-prod.env}
if [ ! -f "$env_file" ]; then
  cat >&2 <<MSG
diagnose: no credentials file at $env_file. Create it with 1Password references, not values:
  CHALK_DATABASE_URL=op://<vault>/<production database item>/credential
  AXIOM_TOKEN=op://<vault>/<Axiom query token item>/credential
  CHALK_LOG_DATASET=<production log dataset>
MSG
  exit 69
fi
if ! command -v op >/dev/null 2>&1; then
  echo "diagnose: the 1Password CLI (op) is not installed; see https://developer.1password.com/docs/cli/get-started/" >&2
  exit 69
fi
exec op run --env-file="$env_file" -- "$@"
