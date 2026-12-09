package sfufleet

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/netip"
	"testing"
	"time"
)

const (
	staleBuild   = "fc816824dfd69ad953c4200d1731041645b9a138"
	currentBuild = "1030545bc399bdfc307f37681e0648b92cc31134"
)

// drainLines runs one pass over a serving window node and returns every drain line it wrote.
func drainLines(t *testing.T, health Health) []map[string]any {
	t.Helper()
	f := newWindowFixture(t)
	var out bytes.Buffer
	f.reconciler.log = slog.New(slog.NewJSONHandler(&out, nil))
	f.state.Nodes = []Node{{
		ID: "window-node", ProviderID: 123, Address: netip.MustParseAddr("192.0.2.9"), Phase: Serving,
		CreatedAt: f.state.ObservedAt.Add(-time.Hour),
	}}
	f.health = health
	f.bound = true
	f.calm()
	f.reconcile(t, Draining)
	var lines []map[string]any
	for _, raw := range bytes.Split(bytes.TrimSpace(out.Bytes()), []byte("\n")) {
		var line map[string]any
		if err := json.Unmarshal(raw, &line); err != nil {
			t.Fatalf("log line %q: %v", raw, err)
		}
		if line["event"] == "sfu_window.drain" {
			lines = append(lines, line)
		}
	}
	return lines
}

func TestAnIncompatibleWindowNodeDrainsWithOneLineNamingBothBuilds(t *testing.T) {
	lines := drainLines(t, Health{
		Incarnation: "first-boot", Admission: false, Incompatible: DrainRevision, Allocations: 2,
		Revision: staleBuild, ControllerRevision: currentBuild,
	})
	if len(lines) != 1 {
		t.Fatalf("got %d drain lines, want 1: %v", len(lines), lines)
	}
	want := map[string]any{
		"level": "WARN", "msg": "SFU window node draining", "node": "window-node", "reason": DrainRevision,
		"node_revision": staleBuild, "controller_revision": currentBuild, "allocations": float64(2),
	}
	for key, value := range want {
		if lines[0][key] != value {
			t.Errorf("%s = %v, want %v", key, lines[0][key], value)
		}
	}
}

func TestAWindowNodeThePlanNoLongerNeedsDrainsAsExcess(t *testing.T) {
	lines := drainLines(t, Health{
		Incarnation: "first-boot", Admission: true, Allocations: 1,
		Revision: staleBuild, ControllerRevision: staleBuild,
	})
	if len(lines) != 1 || lines[0]["reason"] != DrainExcess || lines[0]["level"] != "INFO" || lines[0]["node_revision"] != staleBuild {
		t.Fatalf("got %v, want one INFO excess drain naming the node's build", lines)
	}
}
