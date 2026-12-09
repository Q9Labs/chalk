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

func syncDialEvent(fields string) string {
	return `{"event_id":"` + testEvent + `","seq":0,"elapsed_ms":5,"type":"sync_connect_failed","code":"sync_start_failed","close_code":1006` + fields + `}`
}

// A failed Sync dial names the host it dialled, whether the browser thought it was online, and the
// connection type, with absent where the browser exposes none.
func TestASyncDialFailureCarriesItsNetworkContext(t *testing.T) {
	request, frame := Decode(strings.NewReader(ledgerBatch(syncDialEvent(`,"attempt":3,"sync_host":"sync.chalkmeet.com","online":false,"network_type":"absent","effective_type":"absent"`))))
	if frame != "" || request.Events[0].Rejection() != "" {
		t.Fatalf("frame %q, event %q", frame, request.Events[0].Rejection())
	}
	logs := &bytes.Buffer{}
	Log(context.Background(), slog.New(slog.NewJSONHandler(logs, nil)), request, time.Now(), Stamp{})
	var row map[string]any
	if err := json.Unmarshal(logs.Bytes(), &row); err != nil {
		t.Fatal(err)
	}
	want := map[string]any{"sync_host": "sync.chalkmeet.com", "online": false, "network_type": "absent", "effective_type": "absent", "attempt": 3.0, "close_code": 1006.0}
	for field, value := range want {
		if row[field] != value {
			t.Errorf("row %s = %v, want %v", field, row[field], value)
		}
	}
}

func TestASyncHostIsAHostAndNothingElse(t *testing.T) {
	cases := map[string]string{
		`"sync.chalkmeet.com"`:     "",
		`"127.0.0.1:4100"`:         "",
		`"[::1]:4100"`:             "",
		`"sync.chalkmeet.com/v1"`:  "sync_host_label",
		`"user:pw@sync.chalkmeet"`: "sync_host_label",
		`"Sync.ChalkMeet.com"`:     "sync_host_label",
		`"sync.chalkmeet.com?t=x"`: "sync_host_label",
		`"hello world"`:            "sync_host_label",
	}
	for host, want := range cases {
		request, _ := Decode(strings.NewReader(ledgerBatch(syncDialEvent(`,"sync_host":` + host))))
		if got := request.Events[0].Rejection(); got != want {
			t.Errorf("sync_host %s: rejection %q, want %q", host, got, want)
		}
	}
	request, _ := Decode(strings.NewReader(ledgerBatch(syncDialEvent(`,"effective_type":"5g"`))))
	if got := request.Events[0].Rejection(); got != "effective_type_label" {
		t.Errorf("an unknown effective type: rejection %q", got)
	}
}
