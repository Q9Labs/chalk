package postgres_test

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"os"
	"reflect"
	"regexp"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/obs"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// captureKernelRows sends the obs kernel's rows to a buffer, as JSON lines without slog's own time, level and message.
func captureKernelRows(t *testing.T) *bytes.Buffer {
	var logged bytes.Buffer
	handler := slog.NewJSONHandler(&logged, &slog.HandlerOptions{ReplaceAttr: func(groups []string, attr slog.Attr) slog.Attr {
		if len(groups) == 0 && (attr.Key == slog.TimeKey || attr.Key == slog.LevelKey || attr.Key == slog.MessageKey) {
			return slog.Attr{}
		}
		return attr
	}})
	obs.Configure(obs.Config{Module: "api", Env: "test", SourceID: "src-test", Logger: slog.New(handler)})
	t.Cleanup(func() { obs.Configure(obs.Config{Module: "api", Env: "test", SourceID: "src-test"}) })
	return &logged
}

func evidenceItem(t *testing.T, tx pgx.Tx, recording, job utilities.ID) postgres.RecordingEvidenceItem {
	var tenant [16]byte
	if err := tx.QueryRow(t.Context(), `select tenant_id from recordings where id = $1`, recording.Bytes()).Scan(&tenant); err != nil {
		t.Fatal(err)
	}
	evidence, err := postgres.ReadRecordingEvidence(t.Context(), tx, utilities.IDFromBytes(tenant), recording)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range evidence.Items {
		if item.Declaration.ID == job.String() {
			return item
		}
	}
	t.Fatalf("recording evidence has no item for job %s: %+v", job, evidence)
	return postgres.RecordingEvidenceItem{}
}

// evidenceFixture is a fixture file of observability/fixtures: the job's declaration and rows as diagnose reads them live, its
// Postgres rows and then the kernel rows naming it.
type evidenceFixture struct {
	Description string                           `json:"description"`
	AsofMs      int64                            `json:"asof_ms"`
	Chain       []string                         `json:"chain"`
	Declaration postgres.RecordingJobDeclaration `json:"declaration"`
	Rows        []map[string]any                 `json:"rows"`
}

func evidenceRows(t *testing.T, item postgres.RecordingEvidenceItem) []map[string]any {
	var rows []map[string]any
	if err := json.Unmarshal(item.Rows, &rows); err != nil {
		t.Fatal(err)
	}
	return rows
}

func readEvidenceFixture(t *testing.T, run evidenceRun, logged *bytes.Buffer) map[string]any {
	item := evidenceItem(t, run.tx, run.recording, run.job)
	rows := evidenceRows(t, item)
	decoder := json.NewDecoder(logged)
	for decoder.More() {
		var row map[string]any
		if err := decoder.Decode(&row); err != nil {
			t.Fatal(err)
		}
		if row["job_id"] == run.job.String() {
			rows = append(rows, row)
		}
	}
	return map[string]any{"description": run.description, "declaration": item.Declaration, "rows": rows}
}

var fixtureUUID = regexp.MustCompile(`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`)

const fixtureAnchorMs = 1795600000000

// pinFixture numbers each id in order of first use and puts every time at one anchor, so a rerun writes the same file. The rules
// read durations from row values, never from row times.
func pinFixture(t *testing.T, fixture map[string]any) evidenceFixture {
	raw, err := json.Marshal(fixture)
	if err != nil {
		t.Fatal(err)
	}
	ids := map[string]string{}
	raw = fixtureUUID.ReplaceAllFunc(raw, func(id []byte) []byte {
		if _, seen := ids[string(id)]; !seen {
			ids[string(id)] = "00000000-0000-4000-8000-" + leftPad(len(ids)+1)
		}
		return []byte(ids[string(id)])
	})
	var pinned evidenceFixture
	if err := json.Unmarshal(raw, &pinned); err != nil {
		t.Fatal(err)
	}
	pinned.AsofMs = fixtureAnchorMs + 60_000
	pinned.Declaration.Window.FromMs = fixtureAnchorMs
	if pinned.Declaration.Window.ToMs != nil {
		anchor := int64(fixtureAnchorMs)
		pinned.Declaration.Window.ToMs = &anchor
	}
	for _, row := range pinned.Rows {
		row["est_server_ms"] = float64(fixtureAnchorMs)
		delete(row, "schema_ver")
		if _, kernel := row["seq"]; kernel {
			row["seq"] = float64(1)
		}
	}
	return pinned
}

func leftPad(n int) string {
	digits := []byte("000000000000")
	for i := len(digits) - 1; n > 0; i-- {
		digits[i] = byte('0' + n%10)
		n /= 10
	}
	return string(digits)
}

// writeOrCompare compares parsed JSON, so the file's formatting (pnpm exec oxfmt) never matters.
func writeOrCompare(t *testing.T, path string, value any) {
	encoded, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if os.Getenv("CHALK_CHAIN_WRITE") == "1" {
		if err := os.WriteFile(path, append(encoded, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	committed, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%s: %v (run with CHALK_CHAIN_WRITE=1 to write it)", path, err)
	}
	var got, want any
	if err := json.Unmarshal(encoded, &got); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(committed, &want); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s is not what the pipeline produces now; rerun with CHALK_CHAIN_WRITE=1 if the change is intended. Produced:\n%s", path, encoded)
	}
}
