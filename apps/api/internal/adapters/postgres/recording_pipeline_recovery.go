package postgres

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
)

func (r RecordingPipelineRepository) RecoverExpired(ctx context.Context) ([]recordingpipeline.Job, error) {
	var rows []sqlc.RecoverExpiredRecordingJobsRow
	var metrics []webhookCommitMetric
	err := r.transaction(ctx, func(tx pgx.Tx, queries recordingPipelineQuerier) error {
		var err error
		rows, err = queries.RecoverExpiredRecordingJobs(ctx, int32(recordingpipeline.MaximumRenderDuration/time.Second))
		if err != nil {
			return err
		}
		if err := queries.DrainCaptureStopPublications(ctx, pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}); err != nil {
			return err
		}
		for _, row := range rows {
			if row.State != "terminal_failure" || row.Kind == "transcription" {
				continue
			}
			metric, err := produceRecordingWebhook(ctx, tx, id(row.TenantID), id(row.RecordingID), "failed", timestamp(row.UpdatedAt), row.ErrorCode.String)
			if err != nil {
				return err
			}
			metrics = append(metrics, metric)
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("recover expired recording jobs: %w", err)
	}
	jobs := make([]recordingpipeline.Job, 0, len(rows))
	for _, row := range rows {
		job := mapRecoveredJob(row)
		jobs = append(jobs, job)
		logRecoveredRecordingJob(ctx, job)
		logSlowCaptureRetry(ctx, job, row.RetriesSlowly)
	}
	for _, metric := range metrics {
		metric.Record(ctx)
	}
	r.reportJobsWithoutSource(ctx)
	return jobs, nil
}

// reportJobsWithoutSource tells operators, once per job and API process, that every claim passes over a render or a
// transcription because its capture has no key or no presentation. The job ends at its own deadline.
func (r RecordingPipelineRepository) reportJobsWithoutSource(ctx context.Context) {
	if r.queries == nil || r.reportedWithoutSource == nil {
		return
	}
	jobs, err := r.queries.ListRecordingJobsWithoutSource(ctx)
	if err != nil {
		slog.ErrorContext(ctx, "recording jobs without a source could not be read", "event", "recording.job_passed_over.failed", "error", err)
		return
	}
	for _, job := range jobs {
		if _, reported := r.reportedWithoutSource.LoadOrStore(job.ID, struct{}{}); reported {
			continue
		}
		slog.ErrorContext(ctx, "recording job can never run and is passed over",
			"event", "recording.job_passed_over",
			"tenant_id", job.TenantID.String(), "episode_id", job.EpisodeID.String(),
			"recording_id", job.RecordingID.String(), "job_id", job.ID.String(),
			"kind", job.Kind, "capture_epoch", job.CaptureEpoch,
			"has_presentation", job.HasPresentation, "has_key", job.HasKey, "created_at", timestamp(job.CreatedAt))
	}
}
