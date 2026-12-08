package chalksfu

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// A standing node counts as unavailable when it is draining, answers not-ready, or does not answer at all.
func TestStandingAvailabilityCountsDrainingAndSilentNodes(t *testing.T) {
	serve := func(status int, body string) *httptest.Server {
		server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != protocol.RouteReady {
				http.NotFound(w, r)
				return
			}
			w.WriteHeader(status)
			_, _ = w.Write([]byte(body))
		}))
		t.Cleanup(server.Close)
		return server
	}
	ready := serve(http.StatusOK, `{"draining":false}`)
	draining := serve(http.StatusOK, `{"draining":true}`)
	notReady := serve(http.StatusServiceUnavailable, `{"draining":false}`)
	silent := serve(http.StatusOK, `{}`)
	gone := httptest.NewTLSServer(http.NotFoundHandler())
	goneURL := gone.URL
	gone.Close()

	sfu := config.ChalkSFUConfig{ApplicationID: "test", ServerName: "sfu", RequestTimeout: time.Second}
	control := WindowControl{client: ready.Client()}
	control, err := control.WithStanding(sfu, []config.ChalkSFUNode{
		{ID: "ready", ControlURL: ready.URL}, {ID: "draining", ControlURL: draining.URL},
		{ID: "not-ready", ControlURL: notReady.URL}, {ID: "silent", ControlURL: silent.URL}, {ID: "gone", ControlURL: goneURL},
	})
	if err != nil {
		t.Fatal(err)
	}
	if unavailable, total := control.StandingAvailability(t.Context()); unavailable != 4 || total != 5 {
		t.Fatalf("unavailable=%d total=%d, want 4 of 5", unavailable, total)
	}
}
