package postgres

import (
	"bytes"
	"context"
	"log/slog"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/config"
)

func TestCapturePlanWakeDialsPostgresDirectlyBehindPgBouncer(t *testing.T) {
	for url, want := range map[string]uint16{
		"postgres://user:secret@db.example:6432/chalk?sslmode=disable": directPostgresPort,
		"postgres://user:secret@db.example:5432/chalk?sslmode=disable": directPostgresPort,
		"postgres://user:secret@db.example:7000/chalk?sslmode=disable": 7000,
	} {
		pooled, err := pgx.ParseConfig(url)
		if err != nil {
			t.Fatal(err)
		}
		pooledPort := pooled.Port
		direct := directConnConfig(pooled)
		if direct.Port != want || direct.Host != pooled.Host || direct.User != pooled.User || direct.Password != pooled.Password {
			t.Fatalf("%s dialed %s:%d as %s", url, direct.Host, direct.Port, direct.User)
		}
		if pooled.Port != pooledPort {
			t.Fatal("the pool's own config must not change")
		}
	}
}

// Through a transaction pooler LISTEN succeeds but nothing arrives. The wake must notice and stay degraded, so waits
// keep polling instead of sleeping on a connection that will never wake them.
func TestCapturePlanWakeStaysDegradedWhenNotificationsNeverArrive(t *testing.T) {
	if testing.Short() {
		t.Skip("postgres integration")
	}
	databaseURL := os.Getenv(config.DatabaseURL)
	if databaseURL == "" {
		databaseURL = config.DefaultDatabaseURL
	}
	connConfig, err := pgx.ParseConfig(databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	probe, err := pgx.ConnectConfig(t.Context(), connConfig)
	if err != nil {
		t.Skipf("postgres unavailable: %v", err)
	}
	_ = probe.Close(t.Context())
	var logs bytes.Buffer
	wake := &CapturePlanWake{
		connect:     func(ctx context.Context) (*pgx.Conn, error) { return pgx.ConnectConfig(ctx, connConfig) },
		notify:      func(context.Context, string) error { return nil },
		logger:      slog.New(slog.NewTextHandler(&logs, nil)),
		subscribers: map[string]map[chan struct{}]struct{}{},
	}
	listened, err := wake.listen(t.Context())
	if listened || err == nil || !strings.Contains(err.Error(), "probably pooled") {
		t.Fatalf("an undelivered probe must fail the connection: listened=%v err=%v", listened, err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), capturePlanWakeProbe+time.Second)
	defer cancel()
	wake.Run(ctx)
	if wake.Listening() {
		t.Fatal("wake reported listening without proving delivery")
	}
	if !strings.Contains(logs.String(), "capture_plan.wake_degraded") {
		t.Fatalf("degraded wake must say so: %s", logs.String())
	}
}
