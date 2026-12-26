#!/usr/bin/env bash
# Runs goose with only its PostgreSQL driver. `go tool goose` also compiles the drivers of seven databases Chalk does not use,
# which takes 25 seconds on a machine that has already built the API; this takes one or two.
set -euo pipefail
cd "$(dirname "$0")/.."
exec go run -tags=no_clickhouse,no_libsql,no_mssql,no_mysql,no_sqlite3,no_vertica,no_ydb github.com/pressly/goose/v3/cmd/goose "$@"
