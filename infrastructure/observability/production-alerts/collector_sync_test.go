package main

import (
	"net/http"
	"testing"
)

func TestSyncIsReadyWhenEitherOfItsTwoPortsAnswers(t *testing.T) {
	ready, draining, gone := status(http.StatusOK), status(http.StatusServiceUnavailable), status(http.StatusOK)
	t.Cleanup(ready.Close)
	t.Cleanup(draining.Close)
	gone.Close()
	usual := syncReadinessURLs
	t.Cleanup(func() { syncReadinessURLs = usual })
	for _, turn := range []struct {
		name, first, second string
		value               float64
		reason              string
	}{
		{"the first serves", ready.URL, gone.URL, 0, "ready"},
		{"the second serves", gone.URL, ready.URL, 0, "ready"},
		{"one leaves while the other serves", draining.URL, ready.URL, 0, "ready"},
		{"none serves, one says why", draining.URL, gone.URL, 1, "http_503"},
		{"none answers", gone.URL, gone.URL, 1, "unreachable"},
	} {
		syncReadinessURLs = []string{turn.first, turn.second}
		item := collectReadiness(t.Context(), http.DefaultClient, "")
		if float64(item.Value) != turn.value || item.Reason != turn.reason {
			t.Errorf("%s: %+v", turn.name, item)
		}
	}
}
