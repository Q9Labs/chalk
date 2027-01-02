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

// A standing node admits new classes only when it answers ready, not draining, with its host guard open, and then
// supplies its budget less what it reserves. A draining or guarded node supplies no room but is known to serve the
// classes of the boot it answered from; a node that answers without a boot or not at all is silent.
// Each node's configured region travels with its supply, answered or not, so the plan counts it in its region.
func TestStandingSupplyReadsEachNodesHeadroom(t *testing.T) {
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
	ready := serve(http.StatusOK, `{"protocol":3,"draining":false,"nodeIncarnation":"boot-0","packetBudget":36000,"reservedPackets":24960,"episodePackets":[3480,3480,7170,11520]}`)
	draining := serve(http.StatusServiceUnavailable, `{"protocol":3,"draining":true,"nodeIncarnation":"boot-1","packetBudget":36000}`)
	guarded := serve(http.StatusOK, `{"protocol":3,"draining":false,"nodeIncarnation":"boot-3","packetBudget":36000,"host":{"admissionReason":"cpu_busy"}}`)
	noBoot := serve(http.StatusOK, `{"protocol":3,"draining":false,"packetBudget":36000}`)
	gone := httptest.NewTLSServer(http.NotFoundHandler())
	goneURL := gone.URL
	gone.Close()

	sfu := config.ChalkSFUConfig{ApplicationID: "test", ServerName: "sfu", RequestTimeout: time.Second}
	control := WindowControl{client: ready.Client()}
	control, err := control.WithStanding(sfu, []config.ChalkSFUNode{
		{ID: "ready", Region: "fra1", ControlURL: ready.URL}, {ID: "draining", ControlURL: draining.URL}, {ID: "guarded", ControlURL: guarded.URL},
		{ID: "no-boot", ControlURL: noBoot.URL}, {ID: "gone", Region: "sgp1", ControlURL: goneURL},
	})
	if err != nil {
		t.Fatal(err)
	}
	type view struct {
		boot                sfufleet.NodeBoot
		region              string
		free                int
		admitting, answered bool
	}
	var got []view
	for _, node := range control.StandingSupply(t.Context()) {
		got = append(got, view{node.Boot, node.Region, node.Budget - node.Reserved, node.Admitting, node.Answered})
	}
	want := []view{
		{sfufleet.NodeBoot{Node: "ready", Incarnation: "boot-0"}, "fra1", 11040, true, true},
		{sfufleet.NodeBoot{Node: "draining", Incarnation: "boot-1"}, "", 36000, false, true},
		{sfufleet.NodeBoot{Node: "guarded", Incarnation: "boot-3"}, "", 36000, false, true},
		{sfufleet.NodeBoot{Node: "no-boot"}, "", 0, false, false},
		{sfufleet.NodeBoot{Node: "gone"}, "sgp1", 0, false, false},
	}
	if !slices.Equal(got, want) {
		t.Fatalf("supply = %+v, want %+v", got, want)
	}
}
