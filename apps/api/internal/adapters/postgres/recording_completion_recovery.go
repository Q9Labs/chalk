package postgres

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
)

// RequestCompletionRecovery grants one completion-only claim without resetting
// the automatic attempt budget or replacing the failed authority history.
func (r RecordingPipelineRepository) RequestCompletionRecovery(ctx context.Context, input recordingpipeline.CompletionRecoveryInput, objects recordingpipeline.CompletionRecoveryObjects) error {
	ctx, span := otel.Tracer("chalk/recordingpipeline").Start(ctx, "recording.completion.recovery.request")
	defer span.End()
	outcome, reason := "rejected", "not_eligible"
	defer func() {
		span.SetAttributes(attribute.String("outcome", outcome), attribute.String("reason", reason))
		slog.InfoContext(ctx, "Recording completion recovery request", "event", "recording.completion.recovery.request", "outcome", outcome, "reason", reason, "request_id", input.RequestID.String(), "recording_id", input.RecordingID.String())
	}()
	if !validCompletionRecoveryInput(input, objects) {
		return recordingpipeline.ErrCompletionRecoveryUnavailable
	}
	err := r.transaction(ctx, func(tx pgx.Tx, _ recordingPipelineQuerier) error {
		result, err := requestCompletionRecoveryTx(ctx, tx, input, objects)
		outcome, reason = result.outcome, result.reason
		return err
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return recordingpipeline.ErrCompletionRecoveryUnavailable
	}
	if err != nil {
		return fmt.Errorf("request Recording completion recovery: %w", err)
	}
	if outcome != "replayed" {
		outcome, reason = "accepted", "queued"
	}
	return nil
}
