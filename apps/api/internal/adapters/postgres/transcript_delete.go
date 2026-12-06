package postgres

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/transcripts"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

func (r TranscriptRepository) Delete(ctx context.Context, tenantID, transcriptID utilities.ID) (transcripts.Transcript, error) {
	if r.transactor == nil {
		return transcripts.Transcript{}, transcripts.ErrArtifactRepository
	}
	tx, err := r.transactor.Begin(ctx)
	if err != nil {
		return transcripts.Transcript{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	value, err := deleteTranscriptTx(ctx, tx, tenantID, transcriptID)
	if err != nil {
		return transcripts.Transcript{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return transcripts.Transcript{}, err
	}
	return value, nil
}

func replayDeletedTranscript(ctx context.Context, q *sqlc.Queries, tenantID, transcriptID utilities.ID) (transcripts.Transcript, error) {
	row, err := q.GetTenantTranscriptionForReplay(ctx, sqlc.GetTenantTranscriptionForReplayParams{TenantID: uuid(tenantID), ID: uuid(transcriptID)})
	if errors.Is(err, pgx.ErrNoRows) {
		return transcripts.Transcript{}, transcripts.ErrTranscriptNotFound
	}
	if err != nil {
		return transcripts.Transcript{}, err
	}
	if row.Status != transcripts.StatusDeleted {
		return transcripts.Transcript{}, transcripts.ErrTranscriptNotFound
	}
	return mapTranscript(row), nil
}

func deleteTranscriptTx(ctx context.Context, tx pgx.Tx, tenantID, transcriptID utilities.ID) (transcripts.Transcript, error) {
	q := sqlc.New(tx)
	row, err := q.DeleteTenantTranscription(ctx, sqlc.DeleteTenantTranscriptionParams{TenantID: uuid(tenantID), ID: uuid(transcriptID)})
	if errors.Is(err, pgx.ErrNoRows) {
		return replayDeletedTranscript(ctx, q, tenantID, transcriptID)
	}
	if err != nil {
		return transcripts.Transcript{}, err
	}
	dueAt := time.Now()
	finalizerJobs, err := q.ListTranscriptionFinalizerJobs(ctx, row.ID)
	if err != nil {
		return transcripts.Transcript{}, err
	}
	if len(finalizerJobs) == 0 && row.ArtifactKey.Valid {
		if err := enqueueCleanupTx(ctx, q, row, row.ArtifactKey.String, "final_artifact", dueAt); err != nil {
			return transcripts.Transcript{}, err
		}
	}
	for _, finalizerJob := range finalizerJobs {
		for attempt := 1; attempt <= int(finalizerJob.AttemptCount); attempt++ {
			key := finalArtifactKey(tenantID, transcriptID, attempt)
			if err := enqueueCleanupTx(ctx, q, row, key, "final_artifact", dueAt); err != nil {
				return transcripts.Transcript{}, err
			}
		}
	}
	chunks, err := q.ListTranscriptChunks(ctx, sqlc.ListTranscriptChunksParams{TranscriptID: row.ID, Generation: row.Generation})
	if err != nil {
		return transcripts.Transcript{}, err
	}
	jobs, err := q.ListTranscriptionChunkJobs(ctx, row.ID)
	if err != nil {
		return transcripts.Transcript{}, err
	}
	for _, artifact := range finalizerCleanupArtifacts(tenantID, transcriptID, chunks, jobs) {
		if err := enqueueCleanupTx(ctx, q, row, artifact.key, artifact.kind, dueAt); err != nil {
			return transcripts.Transcript{}, err
		}
	}
	source, err := q.ReleaseRecordingTranscriptionSource(ctx, sqlc.ReleaseRecordingTranscriptionSourceParams{
		RecordingID: row.RecordingID, TenantID: row.TenantID, TranscriptID: row.ID,
		Now: pgtype.Timestamptz{Time: dueAt, Valid: true},
	})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return transcripts.Transcript{}, err
	}
	if err == nil {
		if err := enqueueRecordingTranscriptionSourceCleanupTx(ctx, q, source, dueAt); err != nil {
			return transcripts.Transcript{}, err
		}
	}
	return mapTranscript(row), nil
}

func enqueueCleanupTx(ctx context.Context, q interface {
	CreateTranscriptionCleanupJob(context.Context, sqlc.CreateTranscriptionCleanupJobParams) (sqlc.TranscriptionCleanupJob, error)
}, row sqlc.Transcription, key, kind string, dueAt time.Time) error {
	id, err := utilities.NewID()
	if err != nil {
		return err
	}
	_, err = q.CreateTranscriptionCleanupJob(ctx, sqlc.CreateTranscriptionCleanupJobParams{ID: uuid(id), TenantID: row.TenantID, RecordingID: row.RecordingID, TranscriptID: row.ID, ObjectKey: key, ObjectKind: kind, DueAt: pgtype.Timestamptz{Time: dueAt, Valid: true}})
	return err
}
