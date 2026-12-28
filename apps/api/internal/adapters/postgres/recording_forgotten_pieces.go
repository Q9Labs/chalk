package postgres

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/transcripts"
)

type forgettablePiecesQuerier interface {
	ListRecordingsWithForgettablePieces(context.Context, int32) ([]pgtype.UUID, error)
}

// ForgetDeletedPieces removes the records of recording pieces whose files were deleted over a week ago, for a limited
// number of recordings. The database refuses to remove the allocation of a piece whose file is not deleted.
func (r TranscriptRepository) ForgetDeletedPieces(ctx context.Context, maxRecordings int32) (transcripts.ForgottenPieces, error) {
	var forgotten transcripts.ForgottenPieces
	q, ok := r.queries.(forgettablePiecesQuerier)
	if !ok || r.transactor == nil {
		return forgotten, transcripts.ErrArtifactRepository
	}
	ids, err := q.ListRecordingsWithForgettablePieces(ctx, maxRecordings)
	if err != nil {
		return forgotten, fmt.Errorf("list recordings with forgettable pieces: %w", err)
	}
	for _, id := range ids {
		pieces, err := r.forgetRecordingPieces(ctx, id)
		if err != nil {
			return forgotten, fmt.Errorf("forget recording pieces: %w", err)
		}
		forgotten.Recordings++
		forgotten.Pieces += pieces
	}
	return forgotten, nil
}

func (r TranscriptRepository) forgetRecordingPieces(ctx context.Context, recordingID pgtype.UUID) (int64, error) {
	tx, err := r.transactor.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := sqlc.New(tx)
	// A bundle points at its allocation, and both are checked against the cleanup job, so the job goes last.
	pieces, err := q.ForgetRecordingBundles(ctx, recordingID)
	if err != nil {
		return 0, err
	}
	keys, err := q.ForgetRecordingBundleAllocations(ctx, recordingID)
	if err != nil {
		return 0, err
	}
	if _, err := q.ForgetRecordingPieceCleanupJobs(ctx, sqlc.ForgetRecordingPieceCleanupJobsParams{RecordingID: recordingID, ObjectKeys: keys}); err != nil {
		return 0, err
	}
	return pieces, tx.Commit(ctx)
}
