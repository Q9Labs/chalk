package main

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
)

func TestDemandNotificationWakesTheControllerAtItsPace(t *testing.T) {
	if testing.Short() {
		t.Skip("postgres integration")
	}
	databaseURL := os.Getenv(config.DatabaseURL)
	if databaseURL == "" {
		databaseURL = config.DefaultDatabaseURL
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	connect := func() *pgx.Conn {
		t.Helper()
		conn, err := pgx.Connect(ctx, databaseURL)
		if err != nil {
			t.Skipf("postgres unavailable: %v", err)
		}
		t.Cleanup(func() { conn.Close(context.Background()) })
		return conn
	}
	controller, api := connect(), connect()
	if err := listenForDemand(ctx, controller); err != nil {
		t.Fatal(err)
	}
	notify := func() {
		if _, err := api.Exec(ctx, "select pg_notify($1, 'controller-test')", sfufleet.DemandChannel); err != nil {
			t.Error(err)
		}
	}

	for _, tc := range []struct {
		name     string
		since    time.Duration // how long ago the last pass started
		result   sfufleet.Result
		notify   bool
		earliest time.Duration
		latest   time.Duration
	}{
		// Idle with a quiet fleet: a new Episode is planned after the debounce, not 15 s later.
		{name: "wake", since: 10 * time.Second, notify: true, earliest: wakeDebounce, latest: 2 * time.Second},
		// A wake never brings a pass closer to the last one than the fleet's spacing.
		{name: "spacing", result: sfufleet.Result{Serving: 2}, notify: true, earliest: 4 * time.Second, latest: 5 * time.Second},
		{name: "timer", since: 14 * time.Second, earliest: 900 * time.Millisecond, latest: 2 * time.Second},
	} {
		t.Run(tc.name, func(t *testing.T) {
			started := time.Now().Add(-tc.since)
			if tc.notify {
				// Wait for the notify before the next subtest, so two timers never share the API connection at once.
				sent := make(chan struct{})
				time.AfterFunc(100*time.Millisecond, func() { notify(); close(sent) })
				defer func() { <-sent }()
			}
			begin := time.Now()
			if err := waitForWake(ctx, controller, started, tc.result); err != nil {
				t.Fatal(err)
			}
			if took := time.Since(begin); took < tc.earliest || took > tc.latest {
				t.Fatalf("woke after %v, want %v to %v", took, tc.earliest, tc.latest)
			}
			if controller.IsClosed() {
				t.Fatal("a wait closed the controller's connection and lease")
			}
		})
	}
}
