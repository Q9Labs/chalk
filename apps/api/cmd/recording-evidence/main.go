// recording-evidence prints what Postgres holds about one Recording's pipeline jobs, in the row shape diagnose
// reads (scripts/diagnose-call/live). It is read-only.
//
//	CHALK_DATABASE_URL=... recording-evidence --tenant <uuid> --recording <uuid>
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

func main() {
	if err := run(os.Args[1:], os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "recording-evidence:", err)
		os.Exit(1)
	}
}

func run(args []string, out io.Writer) error {
	flags := flag.NewFlagSet("recording-evidence", flag.ContinueOnError)
	tenantArg := flags.String("tenant", "", "Tenant uuid")
	recordingArg := flags.String("recording", "", "Recording uuid")
	if err := flags.Parse(args); err != nil {
		return err
	}
	tenant, err := utilities.ParseID(*tenantArg)
	if err != nil {
		return fmt.Errorf("--tenant: %w", err)
	}
	recording, err := utilities.ParseID(*recordingArg)
	if err != nil {
		return fmt.Errorf("--recording: %w", err)
	}
	url := os.Getenv("CHALK_DATABASE_URL")
	if url == "" {
		return errors.New("CHALK_DATABASE_URL required")
	}
	signals, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithTimeout(signals, 30*time.Second)
	defer cancel()
	config, err := pgxpool.ParseConfig(url)
	if err != nil {
		return errors.New("invalid database configuration")
	}
	config.ConnConfig.RuntimeParams["default_transaction_read_only"] = "on"
	config.ConnConfig.RuntimeParams["statement_timeout"] = "10s"
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		return errors.New("open recording database")
	}
	defer pool.Close()
	evidence, err := postgres.ReadRecordingEvidence(ctx, pool, tenant, recording)
	var connect *pgconn.ConnectError
	if errors.As(err, &connect) {
		return errors.New("connect to the recording database failed")
	}
	if err != nil {
		return err
	}
	return json.NewEncoder(out).Encode(evidence)
}
