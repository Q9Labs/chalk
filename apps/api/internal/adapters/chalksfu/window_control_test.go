package chalksfu

import (
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
)

func TestWindowIncompatibilityNamesTheFirstFailedCheck(t *testing.T) {
	const want = "1030545bc399bdfc307f37681e0648b92cc31134"
	for _, tc := range []struct {
		name               string
		protocol, budget   int
		revision, expected string
	}{
		{"matching node", minNodeProtocol, WindowPacketBudget, want, ""},
		{"old protocol", minNodeProtocol - 1, WindowPacketBudget, "fc816824dfd69ad953c4200d1731041645b9a138", sfufleet.DrainProtocol},
		{"other build", minNodeProtocol, WindowPacketBudget, "fc816824dfd69ad953c4200d1731041645b9a138", sfufleet.DrainRevision},
		{"small budget", minNodeProtocol, WindowPacketBudget - 1, want, sfufleet.DrainPacketBudget},
	} {
		if got := windowIncompatibility(tc.protocol, tc.revision, want, tc.budget); got != tc.expected {
			t.Errorf("%s: got %q, want %q", tc.name, got, tc.expected)
		}
	}
}
