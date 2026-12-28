package main

import (
	"context"
	"log/slog"
	"net/http"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/config"
)

func TestAStandInServesWithoutBackgroundJobs(t *testing.T) {
	// Every job needs the database, which this wiring does not have.
	w := &apiWiring{cfg: config.Config{API: config.APIConfig{StandIn: true}}, logger: slog.New(slog.DiscardHandler)}
	server := &http.Server{Addr: "127.0.0.1:0"}
	results, err := w.startServersAndWorkers(t.Context(), server)
	if err != nil {
		t.Fatal(err)
	}
	if want := (serverResults{server: results.server}); results != want || results.server == nil {
		t.Fatalf("a stand-in started %+v, want only its server", results)
	}
	if err := server.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := <-results.server; err != nil {
		t.Fatal(err)
	}
}
