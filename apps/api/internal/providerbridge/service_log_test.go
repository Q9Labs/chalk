package providerbridge

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/provideroperations"
)

type fixedExecutor struct{ result ExecutionResult }

func (e fixedExecutor) Dispatch(context.Context, provideroperations.OperationInput) ExecutionResult {
	return e.result
}

func (e fixedExecutor) Reconcile(context.Context, provideroperations.OperationInput) ExecutionResult {
	return e.result
}

func captureLogs(t *testing.T) *bytes.Buffer {
	t.Helper()
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelInfo})))
	t.Cleanup(func() { slog.SetDefault(previous) })
	return &logs
}

func TestRunningTheExecutorAddsNoInfoLines(t *testing.T) {
	logs := captureLogs(t)
	service := Service{executor: fixedExecutor{ExecutionResult{Outcome: provideroperations.OutcomeConfirmed}}}
	service.runExecutor(context.Background(), provideroperations.OperationInput{OperationID: "op-1"}, "dispatch")
	if logs.Len() != 0 {
		t.Fatalf("the executor's start and result lines must be Debug, got %s", logs)
	}
}

func TestAnOperationLogsOneInfoLineWithItsDuration(t *testing.T) {
	logs := captureLogs(t)
	_, err := Service{}.Execute(context.Background(), provideroperations.OperationInput{OperationID: "op-2", Effect: provideroperations.Effect("grant")})
	if err == nil {
		t.Fatal("an unavailable bridge must fail")
	}
	lines := strings.Split(strings.TrimSpace(logs.String()), "\n")
	if len(lines) != 1 {
		t.Fatalf("want one line per operation, got %d: %s", len(lines), logs)
	}
	var line map[string]any
	if err := json.Unmarshal([]byte(lines[0]), &line); err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"operation_id", "outcome", "error_code", "duration_ms"} {
		if _, ok := line[field]; !ok {
			t.Errorf("the line lacks %s: %s", field, lines[0])
		}
	}
	if line["level"] != "ERROR" {
		t.Errorf("a failed operation must stay at Error, got %v", line["level"])
	}
}
