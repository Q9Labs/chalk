package postgres

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
)

var captureMisses, _ = otel.Meter("github.com/q9labs/chalk/apps/api/internal/recordingpipeline").Int64Counter(
	"chalk.api.recording.capture_misses",
	metric.WithDescription("Moments a class video lost, by what was lost and why. near_limit counts warnings at 80 % of a limit."),
	metric.WithUnit("{miss}"),
)

type captureMissQuerier interface {
	NoteRecordingLimit(context.Context, sqlc.NoteRecordingLimitParams) error
	ReportRecordingCaptureMisses(context.Context) ([]sqlc.ReportRecordingCaptureMissesRow, error)
	ListRecordingCapturesToRepair(context.Context) ([]sqlc.ListRecordingCapturesToRepairRow, error)
	RepairRecordingCapture(context.Context, sqlc.RepairRecordingCaptureParams) (int32, error)
}

// SettleCaptureMisses tells operators about each new miss, and saves again what is up now in the classes that still
// record. One class whose repair fails does not keep another from its own.
func (r RecordingPipelineRepository) SettleCaptureMisses(ctx context.Context) error {
	reportErr := r.reportCaptureMisses(ctx)
	recordings, err := r.queries.ListRecordingCapturesToRepair(ctx)
	if err != nil {
		return errors.Join(reportErr, fmt.Errorf("list recording captures to repair: %w", err))
	}
	for _, recording := range recordings {
		repaired, err := r.queries.RepairRecordingCapture(ctx, sqlc.RepairRecordingCaptureParams{TenantID: recording.TenantID, RecordingID: recording.RecordingID})
		if err != nil {
			slog.ErrorContext(ctx, "recording capture could not be repaired", "event", "recording.capture_repair.failed", "recording_id", recording.RecordingID.String(), "error", err)
			continue
		}
		if repaired > 0 {
			slog.InfoContext(ctx, "recording capture repaired", "event", "recording.capture_repaired", "recording_id", recording.RecordingID.String(), "misses", repaired)
		}
	}
	return reportErr
}

func (r RecordingPipelineRepository) reportCaptureMisses(ctx context.Context) error {
	misses, err := r.queries.ReportRecordingCaptureMisses(ctx)
	if err != nil {
		return fmt.Errorf("report recording capture misses: %w", err)
	}
	for _, miss := range misses {
		captureMisses.Add(ctx, int64(miss.Misses), metric.WithAttributes(attribute.String("source", miss.Source), attribute.String("error_code", miss.ErrorCode)))
		attrs := []any{"tenant_id", miss.TenantID.String(), "recording_id", miss.RecordingID.String(),
			"source", miss.Source, "error_code", miss.ErrorCode, "misses", miss.Misses, "first_missed_at", timestamp(miss.FirstMissedAt)}
		if miss.ErrorCode == "near_limit" {
			slog.WarnContext(ctx, "class video is near a limit", append(attrs, "event", "recording.capture_near_limit")...)
			continue
		}
		slog.ErrorContext(ctx, "class video lost a moment", append(attrs, "event", "recording.capture_missed")...)
	}
	return nil
}
