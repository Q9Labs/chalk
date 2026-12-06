package postgres

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/transcripts"
)

type transcriptionRequestReplayQuerier interface {
	GetArtifactJobByIdempotency(context.Context, sqlc.GetArtifactJobByIdempotencyParams) (sqlc.ArtifactJob, error)
	GetTenantTranscriptionForReplay(context.Context, sqlc.GetTenantTranscriptionForReplayParams) (sqlc.Transcription, error)
}

func replayTranscriptionRequest(ctx context.Context, q transcriptionRequestReplayQuerier, input transcripts.RequestInput, firstKey string) (transcripts.Transcript, transcripts.Job, bool, error) {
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

func (r TranscriptRepository) replayRequestedTranscript(ctx context.Context, input transcripts.RequestInput, firstKey string) (transcripts.Transcript, transcripts.Job, bool, error) {
	replayQueries, ok := r.queries.(transcriptionRequestReplayQuerier)
	if !ok {
		return transcripts.Transcript{}, transcripts.Job{}, false, transcripts.ErrArtifactRepository
	}
	return replayTranscriptionRequest(ctx, replayQueries, input, firstKey)
}
