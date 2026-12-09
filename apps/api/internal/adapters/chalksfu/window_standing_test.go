package chalksfu

import (
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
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
	ready := serve(http.StatusOK, `{"draining":false,"packetBudget":36000,"reservedPackets":25000}`)
	draining := serve(http.StatusOK, `{"draining":true,"nodeIncarnation":"boot-1","packetBudget":36000,"reservedPackets":1000}`)
	drainingUnavailable := serve(http.StatusServiceUnavailable, `{"draining":true,"nodeIncarnation":"boot-2"}`)
	guarded := serve(http.StatusOK, `{"draining":false,"nodeIncarnation":"boot-3","host":{"admissionReason":"cpu_busy"}}`)
	drainingNoBoot := serve(http.StatusOK, `{"draining":true}`)
	notReady := serve(http.StatusServiceUnavailable, `{"draining":false}`)
	silent := serve(http.StatusOK, `{}`)
	gone := httptest.NewTLSServer(http.NotFoundHandler())
	goneURL := gone.URL
	gone.Close()

	sfu := config.ChalkSFUConfig{ApplicationID: "test", ServerName: "sfu", RequestTimeout: time.Second}
	control := WindowControl{client: ready.Client()}
	control, err := control.WithStanding(sfu, []config.ChalkSFUNode{
		{ID: "ready", ControlURL: ready.URL}, {ID: "draining", ControlURL: draining.URL}, {ID: "draining-503", ControlURL: drainingUnavailable.URL},
		{ID: "guarded", ControlURL: guarded.URL}, {ID: "draining-no-boot", ControlURL: drainingNoBoot.URL}, {ID: "not-ready", ControlURL: notReady.URL}, {ID: "silent", ControlURL: silent.URL}, {ID: "gone", ControlURL: goneURL},
	})
	if err != nil {
		t.Fatal(err)
	}
	observation := control.StandingAvailability(t.Context())
	if observation.Unavailable != 7 || observation.Total != 8 {
		t.Fatalf("unavailable=%d total=%d, want 7 of 8", observation.Unavailable, observation.Total)
	}
	// Packet pressure reads only the nodes that admit new Episodes.
	if observation.PacketBudget != 36000 || observation.ReservedPackets != 25000 {
		t.Fatalf("packets=%d/%d, want the ready node's 25000/36000", observation.ReservedPackets, observation.PacketBudget)
	}
	// Only a node that says it is draining or guarded, and from which boot, is known to keep serving that boot's classes.
	want := []sfufleet.NodeBoot{{Node: "draining", Incarnation: "boot-1"}, {Node: "draining-503", Incarnation: "boot-2"}, {Node: "guarded", Incarnation: "boot-3"}}
	if !slices.Equal(observation.Serving, want) {
		t.Fatalf("serving = %v, want the draining and guarded nodes", observation.Serving)
	}
}
