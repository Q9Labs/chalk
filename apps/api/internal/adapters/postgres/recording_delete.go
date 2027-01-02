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
	"github.com/q9labs/chalk/apps/api/internal/recordingobjectkey"
	"github.com/q9labs/chalk/apps/api/internal/recordings"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type recordingDeleteLock struct {
	recordingStatus     string
	pipelineFound       bool
	pipelineState       string
	activeRecordingJobs int32
	activeArtifactJobs  int32
}

func (r RecordingRepository) Delete(ctx context.Context, input recordings.DeleteInput) error {
	if r.transactor == nil {
		return fmt.Errorf("delete recording: repository has no transaction boundary")
	}
	tx, err := r.transactor.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin delete recording transaction: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	metric, err := prepareRecordingDelete(ctx, tx, input)
	if err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit delete recording transaction: %w", err)
	}
	metric.Record(ctx)
	return nil
}

func prepareRecordingDelete(ctx context.Context, tx pgx.Tx, input recordings.DeleteInput) (webhookCommitMetric, error) {
	q := sqlc.New(tx)
	jobParams := sqlc.CountActiveRecordingJobsForDeleteParams{TenantID: uuid(input.TenantID), RecordingID: uuid(input.RecordingID)}
	lock, err := lockRecordingForDelete(ctx, q, input, jobParams)
	if err != nil {
		return webhookCommitMetric{}, err
	}
	if lock.recordingStatus == recordings.StatusDeleted {
		return webhookCommitMetric{}, nil
	}
	if err := validateRecordingDelete(lock); err != nil {
		return webhookCommitMetric{}, err
	}
	if err := queueRecordingDeleteObjects(ctx, q, input, jobParams); err != nil {
		return webhookCommitMetric{}, err
	}
	if err := tombstoneRecordingDeleteRows(ctx, q, input, jobParams); err != nil {
		return webhookCommitMetric{}, err
	}
	return settleRecordingDeletionIfClean(ctx, tx, input.TenantID, input.RecordingID)
}

func lockRecordingForDelete(ctx context.Context, q *sqlc.Queries, input recordings.DeleteInput, jobParams sqlc.CountActiveRecordingJobsForDeleteParams) (recordingDeleteLock, error) {
	status, err := lockRecordingLifecycle(ctx, q, input.TenantID, input.RecordingID)
	if errors.Is(err, errRecordingLifecycleDeleted) {
		err = nil
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return recordingDeleteLock{}, recordings.ErrRecordingNotFound
	}
	if err != nil {
		return recordingDeleteLock{}, fmt.Errorf("lock recording for delete: %w", err)
	}
	activeRecordingJobs, err := q.CountActiveRecordingJobsForDelete(ctx, jobParams)
	if err != nil {
		return recordingDeleteLock{}, fmt.Errorf("count active recording jobs: %w", err)
	}
	activeArtifactJobs, err := q.CountActiveArtifactJobsForDelete(ctx, sqlc.CountActiveArtifactJobsForDeleteParams(jobParams))
	if err != nil {
		return recordingDeleteLock{}, fmt.Errorf("count active transcript jobs: %w", err)
	}
	lock := recordingDeleteLock{recordingStatus: status, activeRecordingJobs: activeRecordingJobs, activeArtifactJobs: activeArtifactJobs}
	// Terminal job updates can hold a derivative row and then need the recording
	// row through a status trigger. A delete that is already disqualified must not
	// wait on those derivative rows while it holds the recording row.
	if status == recordings.StatusDeleted || !recordingDeleteStatusAllowed(status) || activeRecordingJobs > 0 || activeArtifactJobs > 0 {
		return lock, nil
	}
	if _, err := q.LockRecordingTranscriptionSourceForDelete(ctx, sqlc.LockRecordingTranscriptionSourceForDeleteParams(jobParams)); err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return recordingDeleteLock{}, fmt.Errorf("lock recording transcription source for delete: %w", err)
	}
	pipeline, pipelineErr := q.GetRecordingPipelineForDelete(ctx, sqlc.GetRecordingPipelineForDeleteParams{TenantID: uuid(input.TenantID), RecordingID: uuid(input.RecordingID)})
	if pipelineErr != nil && !errors.Is(pipelineErr, pgx.ErrNoRows) {
		return recordingDeleteLock{}, fmt.Errorf("lock recording pipeline for delete: %w", pipelineErr)
	}
	lock.pipelineFound = pipelineErr == nil
	lock.pipelineState = pipeline.State
	return lock, nil
}

func validateRecordingDelete(lock recordingDeleteLock) error {
	if !recordingDeleteStatusAllowed(lock.recordingStatus) || lock.activeRecordingJobs > 0 || lock.activeArtifactJobs > 0 {
		return recordings.ErrRecordingDeleteConflict
	}
	if !lock.pipelineFound {
		if lock.recordingStatus == recordings.StatusCompleted || lock.recordingStatus == recordings.StatusFailed {
			return nil
		}
		return recordings.ErrRecordingDeleteConflict
	}
	if !recordingDeletePipelineIdle(lock.pipelineState) {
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
	drain, err := q.GetRecordingDeleteWriteDrain(ctx, sqlc.GetRecordingDeleteWriteDrainParams(jobParams))
	if err != nil {
		return fmt.Errorf("read recording delete write drain: %w", err)
	}
	dueAt := time.Now().UTC()
	if drain.Valid {
		dueAt = drain.Time.UTC().Add(2 * time.Minute)
	}
	prefix := recordingobjectkey.TenantRecordingsPrefix(input.TenantID.String()) + input.RecordingID.String() + "/"
	retiredKeys, err := q.ListRecordingRetiredCaptureBundleKeys(ctx, sqlc.ListRecordingRetiredCaptureBundleKeysParams{
		TenantID: uuid(input.TenantID), RecordingID: uuid(input.RecordingID), RecordingPrefix: pgtype.Text{String: prefix, Valid: true},
	})
	if err != nil {
		return fmt.Errorf("list retired capture bundle keys: %w", err)
	}
	objectKeys := make([]string, 0, len(retiredKeys)+1)
	objectKeys = append(objectKeys, prefix)
	objectKeys = append(objectKeys, retiredKeys...)
	if err := q.QueueRecordingDeleteCleanupJobs(ctx, sqlc.QueueRecordingDeleteCleanupJobsParams{
		TenantID: uuid(input.TenantID), RecordingID: uuid(input.RecordingID), ObjectKeys: objectKeys,
		DueAt: pgtype.Timestamptz{Time: dueAt, Valid: true},
	}); err != nil {
		return fmt.Errorf("queue recording delete objects: %w", err)
	}
	artifactRows, err := q.ListTranscriptionCleanupAttempts(ctx, sqlc.ListTranscriptionCleanupAttemptsParams{
		TenantID: uuid(input.TenantID), RecordingID: uuid(input.RecordingID),
	})
	if err != nil {
		return fmt.Errorf("list recording delete artifact attempts: %w", err)
	}
	transcriptObjects := transcriptionAttemptCleanupObjects(input.TenantID, artifactRows)
	for key := range transcriptObjects {
		if strings.HasPrefix(key, prefix) {
			delete(transcriptObjects, key)
		}
	}
	if err := enqueueCleanupObjectsTx(ctx, q, input.TenantID, input.RecordingID, utilities.ID{}, transcriptObjects, dueAt, true); err != nil {
		return err
	}
	return nil
}

func tombstoneRecordingDeleteRows(ctx context.Context, q *sqlc.Queries, input recordings.DeleteInput, jobParams sqlc.CountActiveRecordingJobsForDeleteParams) error {
	if err := q.TombstoneRecordingTranscripts(ctx, sqlc.TombstoneRecordingTranscriptsParams(jobParams)); err != nil {
		return fmt.Errorf("tombstone recording transcripts: %w", err)
	}
	if err := q.MarkRecordingTranscriptionSourceDeleted(ctx, sqlc.MarkRecordingTranscriptionSourceDeletedParams(jobParams)); err != nil {
		return fmt.Errorf("delete recording transcription source: %w", err)
	}
	if err := q.MarkRecordingPipelineDeleted(ctx, sqlc.MarkRecordingPipelineDeletedParams(jobParams)); err != nil {
		return fmt.Errorf("delete recording pipeline: %w", err)
	}
	if err := q.TombstoneTenantRecording(ctx, sqlc.TombstoneTenantRecordingParams{TenantID: uuid(input.TenantID), ID: uuid(input.RecordingID), DeletedBy: pgtype.Text{String: input.DeletedBy, Valid: true}}); err != nil {
		return fmt.Errorf("tombstone recording: %w", err)
	}
	if err := q.EnableRecordingContentErasure(ctx); err != nil {
		return fmt.Errorf("enable recording content erasure: %w", err)
	}
	if err := q.ScrubRecordingPresentationBaselineContent(ctx, sqlc.ScrubRecordingPresentationBaselineContentParams(jobParams)); err != nil {
		return fmt.Errorf("scrub recording presentation baseline: %w", err)
	}
	if err := q.ScrubRecordingPresentationSourceContent(ctx, sqlc.ScrubRecordingPresentationSourceContentParams(jobParams)); err != nil {
		return fmt.Errorf("scrub recording presentation source: %w", err)
	}
	if err := q.DeleteRecordingPresentationReactionContent(ctx, sqlc.DeleteRecordingPresentationReactionContentParams(jobParams)); err != nil {
		return fmt.Errorf("delete recording presentation reactions: %w", err)
	}
	if err := q.DeleteRecordingScreenAnnotationChanges(ctx, sqlc.DeleteRecordingScreenAnnotationChangesParams(jobParams)); err != nil {
		return fmt.Errorf("delete recording screen annotation changes: %w", err)
	}
	if err := q.DeleteRecordingScreenAnnotationLayers(ctx, sqlc.DeleteRecordingScreenAnnotationLayersParams(jobParams)); err != nil {
		return fmt.Errorf("delete recording screen annotation layers: %w", err)
	}
	if err := q.DeleteRecordingScreenAnnotationBudgets(ctx, uuid(input.RecordingID)); err != nil {
		return fmt.Errorf("delete recording screen annotation budget: %w", err)
	}
	if err := q.DeleteRecordingMoments(ctx, uuid(input.RecordingID)); err != nil {
		return fmt.Errorf("delete recording moments: %w", err)
	}
	if err := q.DeleteRecordingPresentedFiles(ctx, uuid(input.RecordingID)); err != nil {
		return fmt.Errorf("delete recording presented files: %w", err)
	}
	if err := q.DeleteRecordingCaptureMisses(ctx, uuid(input.RecordingID)); err != nil {
		return fmt.Errorf("delete recording capture misses: %w", err)
	}
	return nil
}
