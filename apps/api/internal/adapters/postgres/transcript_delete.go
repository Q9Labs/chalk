package postgres

import (
	"context"
	"errors"
	"sort"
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
	attemptRows, err := q.ListTranscriptionCleanupAttempts(ctx, sqlc.ListTranscriptionCleanupAttemptsParams{
		TenantID: row.TenantID, TranscriptID: row.ID,
	})
	if err != nil {
		return transcripts.Transcript{}, err
	}
	objects := transcriptionAttemptCleanupObjects(tenantID, attemptRows)
	hasFinalizer := false
	for _, attempt := range attemptRows {
		hasFinalizer = hasFinalizer || attempt.ArtifactKind == "transcription_finalize"
	}
	if !hasFinalizer && row.ArtifactKey.Valid {
		objects[row.ArtifactKey.String] = "final_artifact"
	}
	if err := enqueueCleanupObjectsTx(ctx, q, tenantID, utilities.IDFromBytes(row.RecordingID.Bytes), transcriptID, objects, dueAt); err != nil {
		return transcripts.Transcript{}, err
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

func enqueueCleanupObjectsTx(ctx context.Context, q interface {
	CreateTranscriptionCleanupJobs(context.Context, sqlc.CreateTranscriptionCleanupJobsParams) error
}, tenantID, recordingID, transcriptID utilities.ID, objects map[string]string, dueAt time.Time) error {
	if len(objects) == 0 {
		return nil
	}
	finalKeys := make([]string, 0, len(objects))
	tempKeys := make([]string, 0, len(objects))
	for key, kind := range objects {
		switch kind {
		case "final_artifact":
			finalKeys = append(finalKeys, key)
		case "temp_result":
			tempKeys = append(tempKeys, key)
		}
	}
	sort.Strings(finalKeys)
	sort.Strings(tempKeys)
	return q.CreateTranscriptionCleanupJobs(ctx, sqlc.CreateTranscriptionCleanupJobsParams{
		TenantID: uuid(tenantID), RecordingID: uuid(recordingID), TranscriptID: uuid(transcriptID),
		FinalArtifactKeys: finalKeys, TempResultKeys: tempKeys, DueAt: pgtype.Timestamptz{Time: dueAt, Valid: true},
	})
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
