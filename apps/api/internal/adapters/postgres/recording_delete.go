package postgres

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/recordings"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type recordingDeleteLock struct {
	recording           sqlc.LockTenantRecordingForLifecycleRow
	pipelineFound       bool
	pipelineState       string
	activeRecordingJobs int32
	activeArtifactJobs  int32
}

func (r RecordingRepository) Delete(ctx context.Context, input recordings.DeleteInput, deleteObject recordings.DeleteObject) error {
	if r.transactor == nil {
		return fmt.Errorf("delete recording: repository has no transaction boundary")
	}
	tx, err := r.transactor.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin delete recording transaction: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	metrics, replay, err := prepareRecordingDelete(ctx, tx, input)
	if err != nil {
		return err
	}
	commitMessage := "commit delete recording transaction"
	if replay {
		commitMessage = "commit recording delete replay"
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("%s: %w", commitMessage, err)
	}
	for _, metric := range metrics {
		metric.Record(ctx)
	}
	return r.deleteQueuedObjects(ctx, input, deleteObject)
}

func prepareRecordingDelete(ctx context.Context, tx pgx.Tx, input recordings.DeleteInput) ([]webhookCommitMetric, bool, error) {
	q := sqlc.New(tx)
	jobParams := sqlc.CountActiveRecordingJobsForDeleteParams{TenantID: uuid(input.TenantID), RecordingID: uuid(input.RecordingID)}
	lock, err := lockRecordingForDelete(ctx, q, input, jobParams)
	if err != nil {
		return nil, false, err
	}
	if lock.recording.Status == recordings.StatusDeleted {
		return nil, true, nil
	}
	if err := validateRecordingDelete(lock); err != nil {
		return nil, false, err
	}
	if err := queueRecordingDeleteObjects(ctx, q, input, jobParams); err != nil {
		return nil, false, err
	}
	metrics, err := tombstoneRecordingDeleteRows(ctx, tx, q, input, jobParams)
	if err != nil {
		return nil, false, err
	}
	return metrics, false, nil
}

func lockRecordingForDelete(ctx context.Context, q *sqlc.Queries, input recordings.DeleteInput, jobParams sqlc.CountActiveRecordingJobsForDeleteParams) (recordingDeleteLock, error) {
	if err := q.LockRecordingLifecycleAdmission(ctx, input.RecordingID.String()); err != nil {
		return recordingDeleteLock{}, fmt.Errorf("lock recording lifecycle for delete: %w", err)
	}
	if _, err := q.LockRecordingTranscriptionSourceForDelete(ctx, sqlc.LockRecordingTranscriptionSourceForDeleteParams(jobParams)); err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return recordingDeleteLock{}, fmt.Errorf("lock recording transcription source for delete: %w", err)
	}
	activeRecordingJobs, err := q.CountActiveRecordingJobsForDelete(ctx, jobParams)
	if err != nil {
		return recordingDeleteLock{}, fmt.Errorf("count active recording jobs: %w", err)
	}
	activeArtifactJobs, err := q.CountActiveArtifactJobsForDelete(ctx, sqlc.CountActiveArtifactJobsForDeleteParams(jobParams))
	if err != nil {
		return recordingDeleteLock{}, fmt.Errorf("count active transcript jobs: %w", err)
	}
	pipeline, pipelineErr := q.LockRecordingPipelineForDelete(ctx, sqlc.LockRecordingPipelineForDeleteParams{TenantID: uuid(input.TenantID), RecordingID: uuid(input.RecordingID)})
	if pipelineErr != nil && !errors.Is(pipelineErr, pgx.ErrNoRows) {
		return recordingDeleteLock{}, fmt.Errorf("lock recording pipeline for delete: %w", pipelineErr)
	}
	row, err := q.LockTenantRecordingForLifecycle(ctx, sqlc.LockTenantRecordingForLifecycleParams{TenantID: uuid(input.TenantID), ID: uuid(input.RecordingID)})
	if errors.Is(err, pgx.ErrNoRows) {
		return recordingDeleteLock{}, recordings.ErrRecordingNotFound
	}
	if err != nil {
		return recordingDeleteLock{}, fmt.Errorf("lock recording for delete: %w", err)
	}
	return recordingDeleteLock{
		recording:           row,
		pipelineFound:       pipelineErr == nil,
		pipelineState:       pipeline.State,
		activeRecordingJobs: activeRecordingJobs,
		activeArtifactJobs:  activeArtifactJobs,
	}, nil
}

func validateRecordingDelete(lock recordingDeleteLock) error {
	if !recordingDeleteStatusAllowed(lock.recording.Status) {
		return recordings.ErrRecordingDeleteConflict
	}
	if lock.activeRecordingJobs > 0 || lock.activeArtifactJobs > 0 {
		return recordings.ErrRecordingDeleteConflict
	}
	if !lock.pipelineFound || !recordingDeletePipelineIdle(lock.pipelineState) {
		return recordings.ErrRecordingDeleteConflict
	}
	return nil
}

func recordingDeleteStatusAllowed(status string) bool {
	switch status {
	case recordings.StatusCompleted, recordings.StatusFailed, recordings.StatusPending:
		return true
	default:
		return false
	}
}

func recordingDeletePipelineIdle(state string) bool {
	switch state {
	case "capture_complete", "committed", "terminal_failure":
		return true
	default:
		return false
	}
}

func queueRecordingDeleteObjects(ctx context.Context, q *sqlc.Queries, input recordings.DeleteInput, jobParams sqlc.CountActiveRecordingJobsForDeleteParams) error {
	objectRows, err := q.ListTenantRecordingDeleteObjectKeys(ctx, sqlc.ListTenantRecordingDeleteObjectKeysParams(jobParams))
	if err != nil {
		return fmt.Errorf("list recording delete object keys: %w", err)
	}
	drain, err := q.GetRecordingDeleteWriteDrain(ctx, sqlc.GetRecordingDeleteWriteDrainParams(jobParams))
	if err != nil {
		return fmt.Errorf("read recording delete write drain: %w", err)
	}
	dueAt := time.Now().UTC()
	if drain.Valid {
		dueAt = drain.Time.UTC().Add(2 * time.Minute)
	}
	prefix := recordings.TenantStorageKeyPrefix(input.TenantID) + input.RecordingID.String() + "/"
	for _, object := range objectRows {
		if !object.ObjectKey.Valid || object.ObjectKey.String == "" {
			continue
		}
		key := object.ObjectKey.String
		// Presentation asset rows can point at a live Space object such as a whiteboard
		// image. Delete those only when the render copied them into recording storage.
		if object.Shared && !strings.HasPrefix(key, prefix) {
			continue
		}
		if err := queueRecordingDeleteObject(ctx, q, input, key, dueAt); err != nil {
			return err
		}
	}
	return nil
}

func queueRecordingDeleteObject(ctx context.Context, q *sqlc.Queries, input recordings.DeleteInput, key string, dueAt time.Time) error {
	id, err := utilities.NewID()
	if err != nil {
		return err
	}
	if _, err := q.QueueRecordingDeleteCleanupJob(ctx, sqlc.QueueRecordingDeleteCleanupJobParams{ID: uuid(id), TenantID: uuid(input.TenantID), RecordingID: uuid(input.RecordingID), ObjectKey: key, DueAt: pgtype.Timestamptz{Time: dueAt, Valid: true}}); err != nil {
		return fmt.Errorf("queue recording delete object: %w", err)
	}
	return nil
}

func tombstoneRecordingDeleteRows(ctx context.Context, tx pgx.Tx, q *sqlc.Queries, input recordings.DeleteInput, jobParams sqlc.CountActiveRecordingJobsForDeleteParams) ([]webhookCommitMetric, error) {
	metrics := make([]webhookCommitMetric, 0, 2)
	transcriptRows, err := q.TombstoneRecordingTranscripts(ctx, sqlc.TombstoneRecordingTranscriptsParams(jobParams))
	if err != nil {
		return nil, fmt.Errorf("tombstone recording transcripts: %w", err)
	}
	occurredAt := time.Now().UTC()
	for _, transcriptRow := range transcriptRows {
		metric, err := produceTranscriptWebhook(ctx, tx, transcriptRow, "deleted", occurredAt, "")
		if err != nil {
			return nil, fmt.Errorf("produce transcript deleted webhook: %w", err)
		}
		metrics = append(metrics, metric)
	}
	if err := q.MarkRecordingTranscriptionSourceDeleted(ctx, sqlc.MarkRecordingTranscriptionSourceDeletedParams(jobParams)); err != nil {
		return nil, fmt.Errorf("delete recording transcription source: %w", err)
	}
	metric, err := produceRecordingWebhook(ctx, tx, input.TenantID, input.RecordingID, "deleted", occurredAt, "")
	if err != nil {
		return nil, fmt.Errorf("produce recording deleted webhook: %w", err)
	}
	metrics = append(metrics, metric)
	if err := q.MarkRecordingPipelineDeleted(ctx, sqlc.MarkRecordingPipelineDeletedParams(jobParams)); err != nil {
		return nil, fmt.Errorf("delete recording pipeline: %w", err)
	}
	if _, err := q.TombstoneTenantRecording(ctx, sqlc.TombstoneTenantRecordingParams{TenantID: uuid(input.TenantID), ID: uuid(input.RecordingID), DeletedBy: pgtype.Text{String: input.DeletedBy, Valid: true}}); err != nil {
		return nil, fmt.Errorf("tombstone recording: %w", err)
	}
	return metrics, nil
}

func (r RecordingRepository) deleteQueuedObjects(ctx context.Context, input recordings.DeleteInput, deleteObject recordings.DeleteObject) error {
	owner := "recording-delete"
	for {
		now := time.Now().UTC()
		token, err := leaseToken()
		if err != nil {
			return err
		}
		job, err := r.queries.ClaimRecordingTranscriptionCleanupJob(ctx, sqlc.ClaimRecordingTranscriptionCleanupJobParams{
			TenantID: uuid(input.TenantID), RecordingID: uuid(input.RecordingID), Now: pgtype.Timestamptz{Time: now, Valid: true},
			LeaseOwner: pgtype.Text{String: owner, Valid: true}, LeaseTokenHash: leaseHash(token), LeaseExpiresAt: pgtype.Timestamptz{Time: now.Add(2 * time.Minute), Valid: true},
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("claim recording delete object: %w", err)
		}
		if err := r.finishQueuedObject(ctx, job, token, owner, now, deleteObject); err != nil {
			return err
		}
	}
}

func (r RecordingRepository) finishQueuedObject(ctx context.Context, job sqlc.TranscriptionCleanupJob, token, owner string, now time.Time, deleteObject recordings.DeleteObject) error {
	lease := sqlc.CompleteTranscriptionCleanupJobParams{ID: job.ID, Attempt: job.AttemptCount, LeaseOwner: pgtype.Text{String: owner, Valid: true}, LeaseTokenHash: leaseHash(token), Now: pgtype.Timestamptz{Time: now, Valid: true}}
	deleteErr := deleteObject(ctx, job.ObjectKey)
	if deleteErr == nil {
		if _, err := r.queries.CompleteTranscriptionCleanupJob(ctx, lease); err != nil {
			return fmt.Errorf("complete recording delete object cleanup: %w", err)
		}
		return nil
	}
	_, retryErr := r.queries.RetryTranscriptionCleanupJob(ctx, sqlc.RetryTranscriptionCleanupJobParams{
		ID: job.ID, Attempt: job.AttemptCount, LeaseOwner: lease.LeaseOwner, LeaseTokenHash: lease.LeaseTokenHash,
		Now: lease.Now, DueAt: pgtype.Timestamptz{Time: now, Valid: true}, ErrorCode: pgtype.Text{String: "recording_delete_object_failed", Valid: true},
	})
	if retryErr != nil {
		return fmt.Errorf("retry recording delete object cleanup after %w: %v", deleteErr, retryErr)
	}
	return fmt.Errorf("delete queued recording object %s: %w", job.ObjectKey, deleteErr)
}
