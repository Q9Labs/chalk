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

const testChatSend = "6f3f1d0c-8a2b-4c1e-9d3a-2b7e5f4a1c90"

func chatSendEvent(fields string) string {
	return `{"event_id":"` + testEvent + `","seq":0,"elapsed_ms":5,"type":"chat_send","op_id":"` + testChatSend + `"` + fields + `}`
}

// A chat send says how it settled, what the connection was doing when it was sent and how big it
// was, so a message or attachment that got lost shows up in the call's evidence. It never carries text.
func TestAChatSendCarriesItsOutcomeStateAndSize(t *testing.T) {
	request, frame := Decode(strings.NewReader(ledgerBatch(chatSendEvent(`,"outcome":"failed","code":"not_live","state":"reconnecting","phase":"recovering","send_path":"queued","send_failure":"attachment_not_ready","attempt":1,"duration_ms":40,"text_bytes":12,"attachment_count":2,"attachment_bytes":5242880`))))
	if frame != "" || request.Events[0].Rejection() != "" {
		t.Fatalf("frame %q, event %q", frame, request.Events[0].Rejection())
	}
	logs := &bytes.Buffer{}
	Log(context.Background(), slog.New(slog.NewJSONHandler(logs, nil)), request, time.Now(), Stamp{})
	var row map[string]any
	if err := json.Unmarshal(logs.Bytes(), &row); err != nil {
		t.Fatal(err)
	}
	want := map[string]any{"type": "chat_send", "op_id": testChatSend, "outcome": "failed", "code": "not_live", "state": "reconnecting", "phase": "recovering", "send_path": "queued", "send_failure": "attachment_not_ready", "text_bytes": 12.0, "attachment_count": 2.0, "attachment_bytes": 5242880.0}
	for field, value := range want {
		if row[field] != value {
			t.Errorf("row %s = %v, want %v", field, row[field], value)
		}
	}
}

func TestAChatSendRefusesFieldsOutsideItsShape(t *testing.T) {
	cases := map[string]string{
		`,"outcome":"succeeded"`: "",
		``:                       "outcome_missing",
		`,"outcome":"failed","send_path":"later"`:                "send_path_label",
		`,"outcome":"failed","send_failure":"lost"`:              "send_failure_label",
		`,"outcome":"failed","attachment_count":33`:              "attachment_count_range",
		`,"outcome":"failed","upload_failure":"finalize_failed"`: "upload_failure_not_allowed",
	}
	for fields, want := range cases {
		request, _ := Decode(strings.NewReader(ledgerBatch(chatSendEvent(fields))))
		if got := request.Events[0].Rejection(); got != want {
			t.Errorf("fields %s: rejection %q, want %q", fields, got, want)
		}
	}
}
