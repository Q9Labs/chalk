package chalksfu

import (
	"bytes"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// A node that predates receive-only offers reports protocol 2 or none, and the API must not place on it.
func TestVerdictOfRefusesNodesBelowTheProtocolThisAPISends(t *testing.T) {
	for _, tc := range []struct {
		protocol int
		want     verdict
	}{
		{0, verdictTooOld},
		{2, verdictTooOld},
		{minNodeProtocol, verdictCompatible},
		{protocol.WireProtocol, verdictCompatible},
	} {
		if got := verdictOf(tc.protocol); got != tc.want {
			t.Errorf("verdictOf(%d) = %v, want %v", tc.protocol, got, tc.want)
		}
	}
}

// Every new Episode goes to the emptiest node, so one node whose logs stay in its journal hides the SFU
// side of every call placed on it. The line that puts a node into placement names its export state.
func TestANodeEntersPlacementNamingWhetherItsLogsLeaveIt(t *testing.T) {
	on, off := true, false
	for _, tc := range []struct {
		export *bool
		want   string
		level  slog.Level
	}{
		{&on, "on", slog.LevelInfo},
		{&off, "off", slog.LevelWarn},
		{nil, "unknown", slog.LevelInfo},
	} {
		var lines bytes.Buffer
		fleet := &Fleet{
			log:   slog.New(slog.NewTextHandler(&lines, nil)),
			loads: map[string]nodeLoad{}, seen: map[string]sighting{}, verdicts: map[string]verdict{}, standbys: map[string]bool{},
		}
		fleet.record(t.Context(), "sfu-a", protocol.ReadyResponse{
			Protocol: protocol.WireProtocol, Revision: "abc123", NodeIncarnation: "0a1b2c3d", PacketBudget: 1000, LogsExport: tc.export,
		}, time.Now())
		line := lines.String()
		if !strings.Contains(line, `msg="chalk sfu node is ready for placement"`) || !strings.Contains(line, "logs_export="+tc.want) ||
			!strings.Contains(line, "level="+tc.level.String()) {
			t.Errorf("export %s: line = %s", tc.want, line)
		}
	}
}
