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
	"github.com/q9labs/chalk/apps/api/internal/pagination"
	"github.com/q9labs/chalk/apps/api/internal/recordings"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type RecordingRepository struct {
	queries    recordingQuerier
	transactor recordingTransactor
}

type recordingTransactor interface {
	Begin(context.Context) (pgx.Tx, error)
}

type recordingQuerier interface {
	GetTenantRecording(ctx context.Context, arg sqlc.GetTenantRecordingParams) (sqlc.Recording, error)
	ListTenantRecordings(ctx context.Context, arg sqlc.ListTenantRecordingsParams) ([]sqlc.Recording, error)
	ListTenantSpaceRecordings(ctx context.Context, arg sqlc.ListTenantSpaceRecordingsParams) ([]sqlc.Recording, error)
	ClaimRecordingTranscriptionCleanupJob(ctx context.Context, arg sqlc.ClaimRecordingTranscriptionCleanupJobParams) (sqlc.TranscriptionCleanupJob, error)
	CompleteTranscriptionCleanupJob(ctx context.Context, arg sqlc.CompleteTranscriptionCleanupJobParams) (sqlc.TranscriptionCleanupJob, error)
	RetryTranscriptionCleanupJob(ctx context.Context, arg sqlc.RetryTranscriptionCleanupJobParams) (sqlc.TranscriptionCleanupJob, error)
}

func NewRecordingRepository(queries recordingQuerier) RecordingRepository {
	return RecordingRepository{queries: queries}
}

func NewRecordingRepositoryWithPool(queries recordingQuerier, transactor recordingTransactor) RecordingRepository {
	return RecordingRepository{queries: queries, transactor: transactor}
}

func (r RecordingRepository) Get(ctx context.Context, tenantID utilities.ID, recordingID utilities.ID) (recordings.Recording, error) {
	recording, err := r.queries.GetTenantRecording(ctx, sqlc.GetTenantRecordingParams{
		TenantID: uuid(tenantID),
		ID:       uuid(recordingID),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return recordings.Recording{}, recordings.ErrRecordingNotFound
	}
	if err != nil {
		return recordings.Recording{}, fmt.Errorf("get recording: %w", err)
	}

	return mapRecording(recording), nil
}

func (r RecordingRepository) List(ctx context.Context, tenantID utilities.ID, spaceID utilities.ID, episodeID utilities.ID, page pagination.PageRequest) (recordings.RecordingList, error) {
	var rows []sqlc.Recording
	var err error
	if spaceID.IsZero() {
		rows, err = r.queries.ListTenantRecordings(ctx, listTenantRecordingsParams(tenantID, spaceID, episodeID, page))
	} else {
		rows, err = r.queries.ListTenantSpaceRecordings(ctx, listTenantSpaceRecordingsParams(tenantID, spaceID, episodeID, page))
	}
	if err != nil {
		return recordings.RecordingList{}, fmt.Errorf("list recordings: %w", err)
	}

	size := page.Size()
	hasMore := len(rows) > size
	if hasMore {
		rows = rows[:size]
	}

	list := recordings.RecordingList{
		Recordings: make([]recordings.Recording, 0, len(rows)),
		Page:       pagination.Page{PageSize: size, HasMore: hasMore},
	}
	for _, row := range rows {
		list.Recordings = append(list.Recordings, mapRecording(row))
	}
	if hasMore && len(list.Recordings) > 0 {
		last := list.Recordings[len(list.Recordings)-1]
		list.Page.NextCursor = &pagination.Cursor{CreatedAt: last.CreatedAt, ID: last.ID}
	}

	return list, nil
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
	q := sqlc.New(tx)
	if err := q.LockRecordingLifecycleAdmission(ctx, input.RecordingID.String()); err != nil {
		return fmt.Errorf("lock recording lifecycle for delete: %w", err)
	}
	jobParams := sqlc.CountActiveRecordingJobsForDeleteParams{TenantID: uuid(input.TenantID), RecordingID: uuid(input.RecordingID)}
	if _, err := q.LockRecordingTranscriptionSourceForDelete(ctx, sqlc.LockRecordingTranscriptionSourceForDeleteParams(jobParams)); err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("lock recording transcription source for delete: %w", err)
	}
	activeRecordingJobs, err := q.CountActiveRecordingJobsForDelete(ctx, jobParams)
	if err != nil {
		return fmt.Errorf("count active recording jobs: %w", err)
	}
	activeArtifactJobs, err := q.CountActiveArtifactJobsForDelete(ctx, sqlc.CountActiveArtifactJobsForDeleteParams(jobParams))
	if err != nil {
		return fmt.Errorf("count active transcript jobs: %w", err)
	}
	pipeline, pipelineErr := q.LockRecordingPipelineForDelete(ctx, sqlc.LockRecordingPipelineForDeleteParams{TenantID: uuid(input.TenantID), RecordingID: uuid(input.RecordingID)})
	if pipelineErr != nil && !errors.Is(pipelineErr, pgx.ErrNoRows) {
		return fmt.Errorf("lock recording pipeline for delete: %w", pipelineErr)
	}
	params := sqlc.LockTenantRecordingForLifecycleParams{TenantID: uuid(input.TenantID), ID: uuid(input.RecordingID)}
	row, err := q.LockTenantRecordingForLifecycle(ctx, params)
	if errors.Is(err, pgx.ErrNoRows) {
		return recordings.ErrRecordingNotFound
	}
	if err != nil {
		return fmt.Errorf("lock recording for delete: %w", err)
	}
	alreadyDeleted := row.Status == recordings.StatusDeleted
	if !alreadyDeleted {
		if row.Status != recordings.StatusCompleted && row.Status != recordings.StatusFailed && row.Status != recordings.StatusPending {
			return recordings.ErrRecordingDeleteConflict
		}
		if activeRecordingJobs > 0 || activeArtifactJobs > 0 {
			return recordings.ErrRecordingDeleteConflict
		}
		pipelineIdle := pipelineErr == nil && (pipeline.State == "capture_complete" || pipeline.State == "committed" || pipeline.State == "terminal_failure")
		if !pipelineIdle {
			return recordings.ErrRecordingDeleteConflict
		}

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
			id, err := utilities.NewID()
			if err != nil {
				return err
			}
			if _, err := q.CreateTranscriptionCleanupJob(ctx, sqlc.CreateTranscriptionCleanupJobParams{ID: uuid(id), TenantID: uuid(input.TenantID), RecordingID: uuid(input.RecordingID), ObjectKey: key, ObjectKind: "recording_delete", DueAt: pgtype.Timestamptz{Time: dueAt, Valid: true}}); err != nil {
				return fmt.Errorf("queue recording delete object: %w", err)
			}
		}

		metrics := make([]webhookCommitMetric, 0, 2)
		transcriptRows, err := q.TombstoneRecordingTranscripts(ctx, sqlc.TombstoneRecordingTranscriptsParams(jobParams))
		if err != nil {
			return fmt.Errorf("tombstone recording transcripts: %w", err)
		}
		occurredAt := time.Now().UTC()
		for _, transcriptRow := range transcriptRows {
			metric, err := produceTranscriptWebhook(ctx, tx, transcriptRow, "deleted", occurredAt, "")
			if err != nil {
				return fmt.Errorf("produce transcript deleted webhook: %w", err)
			}
			metrics = append(metrics, metric)
		}
		if err := q.MarkRecordingTranscriptionSourceDeleted(ctx, sqlc.MarkRecordingTranscriptionSourceDeletedParams(jobParams)); err != nil {
			return fmt.Errorf("delete recording transcription source: %w", err)
		}
		metric, err := produceRecordingWebhook(ctx, tx, input.TenantID, input.RecordingID, "deleted", occurredAt, "")
		if err != nil {
			return fmt.Errorf("produce recording deleted webhook: %w", err)
		}
		metrics = append(metrics, metric)
		if err := q.MarkRecordingPipelineDeleted(ctx, sqlc.MarkRecordingPipelineDeletedParams(jobParams)); err != nil {
			return fmt.Errorf("delete recording pipeline: %w", err)
		}
		if _, err := q.TombstoneTenantRecording(ctx, sqlc.TombstoneTenantRecordingParams{TenantID: uuid(input.TenantID), ID: uuid(input.RecordingID), DeletedBy: pgtype.Text{String: input.DeletedBy, Valid: true}}); err != nil {
			return fmt.Errorf("tombstone recording: %w", err)
		}
		if err := tx.Commit(ctx); err != nil {
			return fmt.Errorf("commit delete recording transaction: %w", err)
		}
		for _, metric := range metrics {
			metric.Record(ctx)
		}
	} else if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit recording delete replay: %w", err)
	}

	if err := r.deleteQueuedObjects(ctx, input, deleteObject); err != nil {
		return err
	}
	return nil
}

func (r RecordingRepository) deleteQueuedObjects(ctx context.Context, input recordings.DeleteInput, deleteObject recordings.DeleteObject) error {
	now := time.Now().UTC()
	owner := "recording-delete"
	for {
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
		lease := sqlc.CompleteTranscriptionCleanupJobParams{ID: job.ID, Attempt: job.AttemptCount, LeaseOwner: pgtype.Text{String: owner, Valid: true}, LeaseTokenHash: leaseHash(token), Now: pgtype.Timestamptz{Time: now, Valid: true}}
		deleteErr := deleteObject(ctx, job.ObjectKey)
		if deleteErr == nil {
			if _, err := r.queries.CompleteTranscriptionCleanupJob(ctx, lease); err != nil {
				return fmt.Errorf("complete recording delete object cleanup: %w", err)
			}
			continue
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
}

func listTenantRecordingsParams(tenantID utilities.ID, spaceID utilities.ID, episodeID utilities.ID, page pagination.PageRequest) sqlc.ListTenantRecordingsParams {
	cursor := page.Cursor()
	params := sqlc.ListTenantRecordingsParams{
		TenantID:  uuid(tenantID),
		SpaceID:   uuid(spaceID),
		EpisodeID: uuid(episodeID),
		PageSize:  int32(page.Size() + 1),
	}
	if cursor == nil {
		return params
	}

	params.CursorSet = true
	params.CursorCreatedAt = pgtype.Timestamptz{Time: cursor.CreatedAt, Valid: true}
	params.CursorID = uuid(cursor.ID)
	return params
}

func listTenantSpaceRecordingsParams(tenantID utilities.ID, spaceID utilities.ID, episodeID utilities.ID, page pagination.PageRequest) sqlc.ListTenantSpaceRecordingsParams {
	cursor := page.Cursor()
	params := sqlc.ListTenantSpaceRecordingsParams{
		TenantID:  uuid(tenantID),
		SpaceID:   uuid(spaceID),
		EpisodeID: uuid(episodeID),
		PageSize:  int32(page.Size() + 1),
	}
	if cursor == nil {
		return params
	}

	params.CursorSet = true
	params.CursorCreatedAt = pgtype.Timestamptz{Time: cursor.CreatedAt, Valid: true}
	params.CursorID = uuid(cursor.ID)
	return params
}

func mapRecording(recording sqlc.Recording) recordings.Recording {
	return recordings.Recording{
		ID:                 utilities.IDFromBytes(recording.ID.Bytes),
		TenantID:           utilities.IDFromBytes(recording.TenantID.Bytes),
		SpaceID:            utilities.IDFromBytes(recording.SpaceID.Bytes),
		EpisodeID:          utilities.IDFromBytes(recording.EpisodeID.Bytes),
		Status:             recording.Status,
		StorageProvider:    recording.StorageProvider,
		StorageKey:         nullableText(recording.StorageKey),
		StorageContentType: nullableText(recording.StorageContentType),
		StorageSize:        nullableInt64Ptr(recording.StorageSize),
		StorageChecksum:    append([]byte(nil), recording.StorageChecksum...),
		Duration:           time.Duration(nullableInt64(recording.DurationMillis)) * time.Millisecond,
		CompletedAt:        nullableTimestamp(recording.CompletedAt),
		FailureCode:        nullableText(recording.FailureCode),
		Metadata:           jsonRaw(recording.Metadata),
		DeletedAt:          nullableTimestamp(recording.DeletedAt),
		DeletedBy:          nullableText(recording.DeletedBy),
		UpdatedAt:          timestamp(recording.UpdatedAt),
		CreatedAt:          timestamp(recording.CreatedAt),
	}
}

var _ recordings.Repository = RecordingRepository{}
