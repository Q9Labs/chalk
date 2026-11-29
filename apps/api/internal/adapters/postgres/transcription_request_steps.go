package postgres

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/transcripts"
)

type transcriptionReplayQuerier interface {
	GetArtifactJobByIdempotency(context.Context, sqlc.GetArtifactJobByIdempotencyParams) (sqlc.ArtifactJob, error)
	GetTenantTranscriptionForReplay(context.Context, sqlc.GetTenantTranscriptionForReplayParams) (sqlc.Transcription, error)
}

func replayTranscriptionRequest(ctx context.Context, q transcriptionReplayQuerier, input transcripts.RequestInput, firstKey string) (transcripts.Transcript, transcripts.Job, bool, error) {
	existing, err := q.GetArtifactJobByIdempotency(ctx, sqlc.GetArtifactJobByIdempotencyParams{TenantID: uuid(input.TenantID), IdempotencyKey: firstKey})
	if errors.Is(err, pgx.ErrNoRows) {
		return transcripts.Transcript{}, transcripts.Job{}, false, nil
	}
	if err != nil {
		return transcripts.Transcript{}, transcripts.Job{}, false, err
	}
	transcript, err := q.GetTenantTranscriptionForReplay(ctx, sqlc.GetTenantTranscriptionForReplayParams{TenantID: uuid(input.TenantID), ID: existing.TranscriptID})
	if err != nil {
		return transcripts.Transcript{}, transcripts.Job{}, false, err
	}
	if !requestMatchesTranscript(input, transcript) {
		return transcripts.Transcript{}, transcripts.Job{}, false, transcripts.ErrIdempotencyConflict
	}
	return mapTranscript(transcript), mapJob(existing), true, nil
}

func requestTranscriptionInTx(ctx context.Context, tx pgx.Tx, q *sqlc.Queries, input transcripts.RequestInput, firstKey string) (transcripts.Transcript, transcripts.Job, error) {
	if err := lockTranscriptionRequestRecording(ctx, q, input); err != nil {
		return transcripts.Transcript{}, transcripts.Job{}, err
	}
	transcript, job, replayed, err := replayTranscriptionRequest(ctx, q, input, firstKey)
	if err != nil {
		return transcripts.Transcript{}, transcripts.Job{}, err
	}
	if replayed {
		if err := tx.Commit(ctx); err != nil {
			return transcripts.Transcript{}, transcripts.Job{}, err
		}
		return transcript, job, nil
	}
	exists, err := transcriptionExistsForRecording(ctx, q, input)
	if err != nil {
		return transcripts.Transcript{}, transcripts.Job{}, err
	}
	if exists {
		return transcripts.Transcript{}, transcripts.Job{}, transcripts.ErrTranscriptAlreadyExists
	}
	sourceRow, err := lockTranscriptionRequestSource(ctx, q, input)
	if err != nil {
		return transcripts.Transcript{}, transcripts.Job{}, err
	}
	expired, err := expireTranscriptionSourceIfNeeded(ctx, q, sourceRow, input.Now)
	if err != nil {
		return transcripts.Transcript{}, transcripts.Job{}, err
	}
	if expired {
		if err := tx.Commit(ctx); err != nil {
			return transcripts.Transcript{}, transcripts.Job{}, err
		}
		return transcripts.Transcript{}, transcripts.Job{}, transcripts.ErrSourceExpired
	}
	chunks, err := transcriptionRequestChunks(ctx, q, input)
	if err != nil {
		return transcripts.Transcript{}, transcripts.Job{}, err
	}
	source := mapRecordingTranscriptionSource(sourceRow, chunks)
	transcript, jobs, err := admitTranscriptionTx(ctx, q, input, source, chunks, false)
	if err != nil {
		return transcripts.Transcript{}, transcripts.Job{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return transcripts.Transcript{}, transcripts.Job{}, fmt.Errorf("commit transcription request: %w", err)
	}
	if len(jobs) == 0 {
		return transcript, transcripts.Job{}, nil
	}
	return transcript, jobs[0], nil
}

func lockTranscriptionRequestRecording(ctx context.Context, q *sqlc.Queries, input transcripts.RequestInput) error {
	if err := q.LockRecordingLifecycleAdmission(ctx, input.RecordingID.String()); err != nil {
		return fmt.Errorf("lock recording transcription lifecycle: %w", err)
	}
	recording, err := q.LockTenantRecordingForLifecycle(ctx, sqlc.LockTenantRecordingForLifecycleParams{TenantID: uuid(input.TenantID), ID: uuid(input.RecordingID)})
	if errors.Is(err, pgx.ErrNoRows) {
		return transcripts.ErrRecordingNotFound
	}
	if err != nil {
		return fmt.Errorf("lock recording for transcription request: %w", err)
	}
	if recording.Status == "deleted" {
		return transcripts.ErrRecordingNotFound
	}
	return nil
}

func transcriptionExistsForRecording(ctx context.Context, q *sqlc.Queries, input transcripts.RequestInput) (bool, error) {
	_, err := q.GetTenantTranscriptionByRecording(ctx, sqlc.GetTenantTranscriptionByRecordingParams{TenantID: uuid(input.TenantID), RecordingID: uuid(input.RecordingID)})
	if err == nil {
		return true, nil
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	return false, err
}

func lockTranscriptionRequestSource(ctx context.Context, q *sqlc.Queries, input transcripts.RequestInput) (sqlc.RecordingTranscriptionSource, error) {
	sourceRow, err := q.LockRecordingTranscriptionSource(ctx, sqlc.LockRecordingTranscriptionSourceParams{RecordingID: uuid(input.RecordingID), TenantID: uuid(input.TenantID)})
	if errors.Is(err, pgx.ErrNoRows) {
		return sqlc.RecordingTranscriptionSource{}, transcripts.ErrSourceNotReady
	}
	if err != nil {
		return sqlc.RecordingTranscriptionSource{}, err
	}
	return sourceRow, nil
}

func expireTranscriptionSourceIfNeeded(ctx context.Context, q *sqlc.Queries, sourceRow sqlc.RecordingTranscriptionSource, now time.Time) (bool, error) {
	if sourceRow.Status == "ready" && timestamp(sourceRow.ExpiresAt).After(now) {
		return false, nil
	}
	if sourceRow.Status != "ready" {
		return true, nil
	}
	if _, err := q.MarkRecordingTranscriptionSourceExpired(ctx, sqlc.MarkRecordingTranscriptionSourceExpiredParams{RecordingID: sourceRow.RecordingID, TenantID: sourceRow.TenantID, Now: pgtype.Timestamptz{Time: now, Valid: true}}); err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return true, err
	}
	if err := enqueueRecordingTranscriptionSourceCleanupTx(ctx, q, sourceRow, now); err != nil {
		return true, err
	}
	return true, nil
}

func transcriptionRequestChunks(ctx context.Context, q *sqlc.Queries, input transcripts.RequestInput) ([]transcripts.ChunkInput, error) {
	chunkRows, err := q.ListRecordingTranscriptionSourceChunks(ctx, sqlc.ListRecordingTranscriptionSourceChunksParams{RecordingID: uuid(input.RecordingID), TenantID: uuid(input.TenantID)})
	if err != nil {
		return nil, err
	}
	chunks := make([]transcripts.ChunkInput, 0, len(chunkRows))
	for _, chunk := range chunkRows {
		chunks = append(chunks, mapSourceChunk(chunk))
	}
	return chunks, nil
}
