package sdktelemetry

import (
	"strings"
	"testing"
)

// A rejected annotation command says why, which command it was and where. Nothing about the mark itself passes.
func TestARejectedAnnotationCarriesOnlyItsReasonCommandAndSurface(t *testing.T) {
	cases := map[string]string{
		`,"reject_reason":"invalid_target","command_kind":"commit","surface":"document"`:        "",
		`,"reject_reason":"delivery_unknown","command_kind":"undo","surface":"screen"`:          "",
		`,"command_kind":"commit","surface":"document"`:                                         "reject_reason_missing",
		`,"reject_reason":"because","command_kind":"commit","surface":"document"`:               "reject_reason_label",
		`,"reject_reason":"paused","command_kind":"scribble","surface":"document"`:              "command_kind_label",
		`,"reject_reason":"paused","command_kind":"commit","surface":"whiteboard"`:              "surface_label",
		`,"reject_reason":"paused","command_kind":"commit","surface":"document","state":"live"`: "state_not_allowed",
	}
	for fields, want := range cases {
		event := `{"event_id":"` + testEvent + `","seq":0,"elapsed_ms":5,"type":"annotation_rejected"` + fields + `}`
		request, _ := Decode(strings.NewReader(ledgerBatch(event)))
		if got := request.Events[0].Rejection(); got != want {
			t.Errorf("fields %s: rejection %q, want %q", fields, got, want)
		}
	}
}
