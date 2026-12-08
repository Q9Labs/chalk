package chalksfu

import (
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// A standing node counts as unavailable when it is draining, its host guard has closed admission, it answers not-ready, or it
// does not answer at all.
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
	drainingUnavailable := serve(http.StatusServiceUnavailable, `{"draining":true}`)
	guarded := serve(http.StatusOK, `{"draining":false,"host":{"admissionReason":"cpu_busy"}}`)
	notReady := serve(http.StatusServiceUnavailable, `{"draining":false}`)
	silent := serve(http.StatusOK, `{}`)
	gone := httptest.NewTLSServer(http.NotFoundHandler())
	goneURL := gone.URL
	gone.Close()

	sfu := config.ChalkSFUConfig{ApplicationID: "test", ServerName: "sfu", RequestTimeout: time.Second}
	control := WindowControl{client: ready.Client()}
	control, err := control.WithStanding(sfu, []config.ChalkSFUNode{
		{ID: "ready", ControlURL: ready.URL}, {ID: "draining", ControlURL: draining.URL}, {ID: "draining-503", ControlURL: drainingUnavailable.URL},
		{ID: "guarded", ControlURL: guarded.URL}, {ID: "not-ready", ControlURL: notReady.URL}, {ID: "silent", ControlURL: silent.URL}, {ID: "gone", ControlURL: goneURL},
	})
	if err != nil {
		t.Fatal(err)
	}
	observation := control.StandingAvailability(t.Context())
	if observation.Unavailable != 6 || observation.Total != 7 {
		t.Fatalf("unavailable=%d total=%d, want 6 of 7", observation.Unavailable, observation.Total)
	}
	// Only a node that says it is draining or guarded is known to keep serving its classes.
	if !slices.Equal(observation.Serving, []string{"draining", "draining-503", "guarded"}) {
		t.Fatalf("serving = %v, want the draining and guarded nodes", observation.Serving)
	}
}
