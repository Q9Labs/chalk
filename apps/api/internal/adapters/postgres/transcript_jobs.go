package postgres

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/obs"
	"github.com/q9labs/chalk/apps/api/internal/transcripts"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// init gives kernel records a valid envelope in test binaries, which never run
// the API's obs.Configure; the API replaces it with the real environment at
// startup.
func init() {
	obs.Configure(obs.Config{Mode: obs.ModeAuto, Module: "api", Env: "test"})
}

// emitClaimedTranscriptJob records the lease a claim committed: a first attempt
// was pending and every later one was retryable or an expired lease.
func emitClaimedTranscriptJob(ctx context.Context, row sqlc.ArtifactJob) {
	from := transcripts.JobStatePending
	if row.AttemptCount > 1 {
		from = transcripts.JobStateRetryable
	}
	obs.Transition(ctx, obs.Move{Machine: obs.MachineTranscriptJob, From: from, To: row.State, Trigger: "claim"}, transcriptJobTrail(row)...)
}

// emitRecoveredTranscriptJobs records each recovery a commit carried: every
// returned row was leased and is now retryable or dead_letter.
func emitRecoveredTranscriptJobs(ctx context.Context, rows []sqlc.ArtifactJob) {
	for _, row := range rows {
		if row.ArtifactKind != "transcription_chunk" && row.ArtifactKind != "transcription_finalize" {
			continue
		}
		obs.Transition(ctx, obs.Move{Machine: obs.MachineTranscriptJob, From: transcripts.JobStateLeased, To: row.State, Trigger: "recover", Reason: obs.ReasonTranscriptLeaseExpired}, transcriptJobTrail(row)...)
	}
}

func transcriptJobTrail(row sqlc.ArtifactJob) []slog.Attr {
	return []slog.Attr{obs.F(obs.FieldJobID, utilities.IDFromBytes(row.ID.Bytes).String()), obs.F(obs.FieldAttempt, int(row.AttemptCount))}
}

func (r TranscriptRepository) Claim(ctx context.Context, input transcripts.ClaimInput) (_ transcripts.Assignment, err error) {
	defer func() { err = artifactRepositoryFailure(err) }()
	if r.transactor == nil {
		return transcripts.Assignment{}, transcripts.ErrArtifactRepository
	}
	tx, err := r.transactor.Begin(ctx)
	if err != nil {
		return transcripts.Assignment{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := sqlc.New(tx)
	recoveredJobs, err := recoverTranscriptJobsTx(ctx, tx, input.Now, input.Now)
	if err != nil {
		return transcripts.Assignment{}, err
	}

	token, err := leaseToken()
	if err != nil {
		return transcripts.Assignment{}, err
	}
	now := input.Now
	expiry := now.Add(input.LeaseDuration)
	job, err := q.ClaimArtifactJob(ctx, sqlc.ClaimArtifactJobParams{LeaseTokenHash: leaseHash(token), LeaseOwner: text(&input.Owner), LeaseExpiresAt: pgtype.Timestamptz{Time: expiry, Valid: true}, Now: pgtype.Timestamptz{Time: now, Valid: true}})
	if errors.Is(err, pgx.ErrNoRows) {
		if err := commitRecoveredTranscriptJobsTx(ctx, tx, recoveredJobs); err != nil {
			return transcripts.Assignment{}, err
		}
		emitRecoveredTranscriptJobs(ctx, recoveredJobs)
		return transcripts.Assignment{}, transcripts.ErrNoClaimableJob
	}
	if err != nil {
		return transcripts.Assignment{}, fmt.Errorf("claim artifact job: %w", err)
	}
	sourceRow, err := q.GetRecordingTranscriptionSource(ctx, sqlc.GetRecordingTranscriptionSourceParams{RecordingID: job.RecordingID, TenantID: job.TenantID})
	if err != nil {
		return transcripts.Assignment{}, fmt.Errorf("load claimed source: %w", err)
	}
	sourceChunk, err := q.GetRecordingTranscriptionSourceChunk(ctx, sqlc.GetRecordingTranscriptionSourceChunkParams{ID: job.ChunkID, RecordingID: job.RecordingID, TenantID: job.TenantID})
	if err != nil {
		return transcripts.Assignment{}, fmt.Errorf("load claimed source chunk: %w", err)
	}
	transcript, err := q.MarkTranscriptionTranscribing(ctx, sqlc.MarkTranscriptionTranscribingParams{TenantID: job.TenantID, ID: job.TranscriptID})
	if errors.Is(err, pgx.ErrNoRows) {
		if _, err := q.CancelArtifactJob(ctx, sqlc.CancelArtifactJobParams{ID: job.ID, Attempt: job.AttemptCount, LeaseOwner: text(&input.Owner), LeaseTokenHash: leaseHash(token), ErrorCode: text(stringPtr("transcript_not_claimable")), ErrorDetail: text(stringPtr("transcript is deleted or terminal")), Now: pgtype.Timestamptz{Time: now, Valid: true}}); err != nil {
			return transcripts.Assignment{}, fmt.Errorf("cancel unclaimable artifact job: %w", err)
		}
		if err := commitRecoveredTranscriptJobsTx(ctx, tx, recoveredJobs); err != nil {
			return transcripts.Assignment{}, err
		}
		emitRecoveredTranscriptJobs(ctx, recoveredJobs)
		emitClaimedTranscriptJob(ctx, job)
		obs.Transition(ctx, obs.Move{Machine: obs.MachineTranscriptJob, From: transcripts.JobStateLeased, To: transcripts.JobStateCancelled, Trigger: "cancel"}, transcriptJobTrail(job)...)
		return transcripts.Assignment{}, transcripts.ErrStaleLease
	}
	if err != nil {
		return transcripts.Assignment{}, fmt.Errorf("mark transcript transcribing: %w", err)
	}
	metric, err := produceTranscriptWebhook(ctx, tx, transcript, "started", now, "")
	if err != nil {
		return transcripts.Assignment{}, err
	}
	if err := commitRecoveredTranscriptJobsTx(ctx, tx, recoveredJobs); err != nil {
		return transcripts.Assignment{}, err
	}
	emitRecoveredTranscriptJobs(ctx, recoveredJobs)
	emitClaimedTranscriptJob(ctx, job)
	metric.Record(ctx)
	chunkInput := mapSourceChunk(sourceChunk)
	chunkInput.ResultKey = chunkResultKey(
		utilities.IDFromBytes(job.TenantID.Bytes),
		utilities.IDFromBytes(job.TranscriptID.Bytes),
		sourceChunk.Generation,
		int(sourceChunk.ChunkIndex),
		int(job.AttemptCount),
	)
	source := mapRecordingTranscriptionSource(sourceRow, []transcripts.ChunkInput{chunkInput})
	return transcripts.Assignment{Job: mapJob(job), LeaseToken: token, Chunk: &chunkInput, Source: &source, Transcript: mapTranscript(transcript)}, nil
}

func (r TranscriptRepository) Heartbeat(ctx context.Context, input transcripts.LeaseInput, expiresAt time.Time) (transcripts.Job, error) {
	return r.mutateLease(ctx, input, func(q transcriptArtifactQuerier, hash []byte) (sqlc.ArtifactJob, error) {
		return q.HeartbeatArtifactJob(ctx, sqlc.HeartbeatArtifactJobParams{ID: uuid(input.JobID), Attempt: int32(input.Attempt), LeaseOwner: text(&input.LeaseOwner), LeaseTokenHash: hash, LeaseExpiresAt: pgtype.Timestamptz{Time: expiresAt, Valid: true}, Now: pgtype.Timestamptz{Time: input.Now, Valid: true}})
	})
}

func (r TranscriptRepository) Retry(ctx context.Context, input transcripts.RetryInput) (transcripts.Job, error) {
	if r.transactor == nil {
		return transcripts.Job{}, transcripts.ErrArtifactRepository
	}
	tx, err := r.transactor.Begin(ctx)
	if err != nil {
		return transcripts.Job{}, err
	}
	defer tx.Rollback(ctx)
	q := sqlc.New(tx)
	transactionRepository := NewTranscriptRepository(q)
	_, err = transactionRepository.mutateLease(ctx, input.LeaseInput, func(q transcriptArtifactQuerier, hash []byte) (sqlc.ArtifactJob, error) {
		return q.RetryArtifactJob(ctx, sqlc.RetryArtifactJobParams{ID: uuid(input.JobID), Attempt: int32(input.Attempt), LeaseOwner: text(&input.LeaseOwner), LeaseTokenHash: hash, AvailableAt: pgtype.Timestamptz{Time: input.AvailableAt, Valid: true}, ErrorCode: text(&input.ErrorCode), ErrorDetail: text(&input.ErrorDetail), Terminal: input.Terminal, Now: pgtype.Timestamptz{Time: input.Now, Valid: true}})
	})
	if err != nil {
		return transcripts.Job{}, err
	}
	row, err := q.GetArtifactJob(ctx, uuid(input.JobID))
	if err != nil {
		return transcripts.Job{}, err
	}
	metric, err := produceFailedTranscriptJobWebhook(ctx, tx, row)
	if err != nil {
		return transcripts.Job{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return transcripts.Job{}, err
	}
	obs.Transition(ctx, obs.Move{Machine: obs.MachineTranscriptJob, From: transcripts.JobStateLeased, To: row.State, Trigger: "retry"}, transcriptJobTrail(row)...)
	metric.Record(ctx)
	return mapJob(row), nil
}

func (r TranscriptRepository) Release(ctx context.Context, input transcripts.LeaseInput) (transcripts.Job, error) {
	return r.mutateLease(ctx, input, func(q transcriptArtifactQuerier, hash []byte) (sqlc.ArtifactJob, error) {
		return q.ReleaseArtifactJob(ctx, sqlc.ReleaseArtifactJobParams{ID: uuid(input.JobID), Attempt: int32(input.Attempt), LeaseOwner: text(&input.LeaseOwner), LeaseTokenHash: hash, Now: pgtype.Timestamptz{Time: input.Now, Valid: true}})
	})
}

func (r TranscriptRepository) Complete(ctx context.Context, input transcripts.LeaseInput) (transcripts.Job, error) {
	return r.mutateLease(ctx, input, func(q transcriptArtifactQuerier, hash []byte) (sqlc.ArtifactJob, error) {
		return q.CompleteArtifactJob(ctx, sqlc.CompleteArtifactJobParams{ID: uuid(input.JobID), Attempt: int32(input.Attempt), LeaseOwner: text(&input.LeaseOwner), LeaseTokenHash: hash, Now: pgtype.Timestamptz{Time: input.Now, Valid: true}})
	})
}

func (r TranscriptRepository) Cancel(ctx context.Context, input transcripts.CancelInput) (transcripts.Job, error) {
	job, err := r.mutateLease(ctx, input.LeaseInput, func(q transcriptArtifactQuerier, hash []byte) (sqlc.ArtifactJob, error) {
		return q.CancelArtifactJob(ctx, sqlc.CancelArtifactJobParams{ID: uuid(input.JobID), Attempt: int32(input.Attempt), LeaseOwner: text(&input.LeaseOwner), LeaseTokenHash: hash, ErrorCode: text(&input.ErrorCode), ErrorDetail: text(&input.ErrorDetail), Now: pgtype.Timestamptz{Time: input.Now, Valid: true}})
	})
	if err != nil {
		return job, err
	}
	obs.Transition(ctx, obs.Move{Machine: obs.MachineTranscriptJob, From: transcripts.JobStateLeased, To: job.State, Trigger: "cancel"},
		obs.F(obs.FieldJobID, job.ID.String()), obs.F(obs.FieldAttempt, job.Attempt))
	return job, nil
}

func (r TranscriptRepository) Requeue(ctx context.Context, jobID utilities.ID, availableAt time.Time) (transcripts.Job, error) {
	row, err := r.artifactQueries().RequeueArtifactJob(ctx, sqlc.RequeueArtifactJobParams{ID: uuid(jobID), AvailableAt: pgtype.Timestamptz{Time: availableAt, Valid: true}})
	if errors.Is(err, pgx.ErrNoRows) {
		return transcripts.Job{}, transcripts.ErrJobNotFound
	}
	if err != nil {
		return transcripts.Job{}, err
	}
	return mapJob(row), nil
}

func (r TranscriptRepository) RecoverExpired(ctx context.Context, now, availableAt time.Time) ([]transcripts.Job, error) {
	if r.transactor == nil {
		return nil, transcripts.ErrArtifactRepository
	}
	tx, err := r.transactor.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	rows, err := recoverTranscriptJobsTx(ctx, tx, now, availableAt)
	if err != nil {
		return nil, err
	}
	jobs := make([]transcripts.Job, 0, len(rows))
	for _, row := range rows {
		jobs = append(jobs, mapJob(row))
	}
	if err := commitRecoveredTranscriptJobsTx(ctx, tx, rows); err != nil {
		return nil, err
	}
	return jobs, nil
}
