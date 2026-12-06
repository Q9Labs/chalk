package postgres

import (
	"bytes"
	"context"
	"log/slog"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
)

func TestRecordingRecoveryDiagnosticsDoNotLeakPrivateFields(t *testing.T) {
	secret := "synthetic-private-lease-and-media-text"
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })

	logRecoveredRecordingJob(t.Context(), recordingpipeline.Job{
		ErrorCode: &secret, ErrorDetail: &secret, IdempotencyKey: secret,
		LeaseToken: &secret, LeaseOwner: &secret,
	})
	if logs.Len() == 0 {
		t.Fatal("recovery emitted no diagnostic")
	}
	if strings.Contains(logs.String(), secret) {
		t.Fatal("private job fields reached telemetry")
	}
}

type capturedRecords struct{ records []slog.Record }

func (c *capturedRecords) Enabled(context.Context, slog.Level) bool { return true }
func (c *capturedRecords) Handle(_ context.Context, record slog.Record) error {
	c.records = append(c.records, record.Clone())
	return nil
}
func (c *capturedRecords) WithAttrs([]slog.Attr) slog.Handler { return c }
func (c *capturedRecords) WithGroup(string) slog.Handler      { return c }

// The OTLP bridge exports a named type as "unhandled: (recordingpipeline.JobKind) capture", so the
// recovery events pass each enum as a plain string.
func TestRecordingRecoveryDiagnosticsLogPlainEnumValues(t *testing.T) {
	captured := &capturedRecords{}
	previous := slog.Default()
	slog.SetDefault(slog.New(captured))
	t.Cleanup(func() { slog.SetDefault(previous) })

	logRecoveredRecordingJob(t.Context(), recordingpipeline.Job{Kind: recordingpipeline.JobKindCapture, State: recordingpipeline.JobStateTerminalFailure})
	logExpiredRecordingReservation(t.Context(), recordingpipeline.Reservation{State: recordingpipeline.ReservationStateExpired})
	want := []map[string]string{
		{"event": "recording.job_recovered", "kind": "capture", "state": "terminal_failure"},
		{"event": "recording.reservation_expired", "state": "expired"},
	}
	if len(captured.records) != len(want) {
		t.Fatalf("logged %d records, want %d", len(captured.records), len(want))
	}
	for index, record := range captured.records {
		values := map[string]slog.Value{}
		record.Attrs(func(attr slog.Attr) bool {
			values[attr.Key] = attr.Value
			return true
		})
		for key, value := range want[index] {
			if got := values[key]; got.Kind() != slog.KindString || got.String() != value {
				t.Errorf("%s %s = %v (%s), want the string %q", want[index]["event"], key, got.Any(), got.Kind(), value)
			}
		}
	}
}
