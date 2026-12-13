package observability

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"testing"
)

// diagnose reads media.connection_replacement by Episode and Participant. Without those ids the cause of a replaced
// connection never reached a verdict (a production class had to be joined by trace id by hand).
func TestAReplacementNamesWhoseConnectionWasReplaced(t *testing.T) {
	var logs bytes.Buffer
	ctx := context.WithValue(context.Background(), requestLoggerContextKey{}, slog.New(slog.NewJSONHandler(&logs, nil)))
	LogMediaConnectionReplacement(ctx, "receive_stalled", "tenant-1", "episode-1", "participant-1", "conn-2")
	var line map[string]any
	if err := json.Unmarshal(logs.Bytes(), &line); err != nil {
		t.Fatalf("log line %q: %v", logs.String(), err)
	}
	want := map[string]string{"event": "media.connection_replacement", "replacement_cause": "receive_stalled", "tenant_id": "tenant-1", "episode_id": "episode-1", "participant_id": "participant-1", "connection_id": "conn-2"}
	for key, value := range want {
		if line[key] != value {
			t.Errorf("%s = %v, want %q", key, line[key], value)
		}
	}
}

func TestAnUnknownReplacementCauseLogsNothing(t *testing.T) {
	var logs bytes.Buffer
	ctx := context.WithValue(context.Background(), requestLoggerContextKey{}, slog.New(slog.NewJSONHandler(&logs, nil)))
	LogMediaConnectionReplacement(ctx, "made_up", "tenant-1", "episode-1", "participant-1", "conn-2")
	if logs.Len() != 0 {
		t.Errorf("logged %q for an unknown cause", logs.String())
	}
}
