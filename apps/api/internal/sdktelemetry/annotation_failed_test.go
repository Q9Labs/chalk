package sdktelemetry

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"testing"
	"time"
)

func annotationFailedEvent(fields string) string {
	return `{"event_id":"` + testEvent + `","seq":0,"elapsed_ms":5,"type":"annotation_failed"` + fields + `}`
}

// A mark that did not apply says where, what and why, so "The mark could not be applied." can be traced to Sync's
// refusal, a delivery Sync never confirmed, or a lost annotation connection. It never carries the mark itself.
func TestAnAnnotationFailureCarriesItsSurfaceCommandAndReason(t *testing.T) {
	request, frame := Decode(strings.NewReader(ledgerBatch(annotationFailedEvent(`,"annotation_surface":"document","annotation_command":"commit","annotation_failure":"capacity","state":"live","phase":"live"`))))
	if frame != "" || request.Events[0].Rejection() != "" {
		t.Fatalf("frame %q, event %q", frame, request.Events[0].Rejection())
	}
	logs := &bytes.Buffer{}
	Log(context.Background(), slog.New(slog.NewJSONHandler(logs, nil)), request, time.Now(), Stamp{})
	var row map[string]any
	if err := json.Unmarshal(logs.Bytes(), &row); err != nil {
		t.Fatal(err)
	}
	want := map[string]any{"type": "annotation_failed", "annotation_surface": "document", "annotation_command": "commit", "annotation_failure": "capacity", "state": "live", "phase": "live"}
	for field, value := range want {
		if row[field] != value {
			t.Errorf("row %s = %v, want %v", field, row[field], value)
		}
	}
}

func TestAnAnnotationFailureRefusesFieldsOutsideItsShape(t *testing.T) {
	cases := map[string]string{
		`,"annotation_surface":"screen","annotation_command":"undo","annotation_failure":"delivery_unknown"`:                    "",
		`,"annotation_surface":"screen","annotation_command":"commit"`:                                                          "annotation_failure_missing",
		`,"annotation_surface":"board","annotation_command":"commit","annotation_failure":"capacity"`:                           "annotation_surface_label",
		`,"annotation_surface":"document","annotation_command":"draw","annotation_failure":"capacity"`:                          "annotation_command_label",
		`,"annotation_surface":"document","annotation_command":"commit","annotation_failure":"too big"`:                         "annotation_failure_label",
		`,"annotation_surface":"document","annotation_command":"commit","annotation_failure":"capacity","send_failure":"other"`: "send_failure_not_allowed",
	}
	for fields, want := range cases {
		request, _ := Decode(strings.NewReader(ledgerBatch(annotationFailedEvent(fields))))
		if got := request.Events[0].Rejection(); got != want {
			t.Errorf("fields %s: rejection %q, want %q", fields, got, want)
		}
	}
}
