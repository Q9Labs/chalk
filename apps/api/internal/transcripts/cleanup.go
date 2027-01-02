package transcripts

import (
	"context"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/jobqueue"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

const (
	CleanupStatePending   = "pending"
	CleanupStateLeased    = "leased"
	CleanupStateRetryable = "retryable"
	CleanupStateCompleted = "completed"
	CleanupStateDead      = "dead_letter"
)

type CleanupJob struct {
	ID                 utilities.ID
	TenantID           utilities.ID
	RecordingID        utilities.ID
	TranscriptID       utilities.ID
	ObjectKey          string
	ObjectKind         string
	DueAt              time.Time
	State              string
	Attempt            int
	AttemptLimit       int
	LeaseOwner         string
	LeaseExpiresAt     *time.Time
	ErrorCode          string
	ErrorDetail        string
	VerifiedAt         *time.Time
	ProviderCopyStatus string
}

type CleanupEnqueueInput struct {
	TenantID     utilities.ID
	RecordingID  utilities.ID
	TranscriptID utilities.ID
	ObjectKey    string
	ObjectKind   string
	DueAt        time.Time
}

type CleanupClaimInput struct {
	Owner         string
	LeaseDuration time.Duration
	Now           time.Time
}

type CleanupLeaseInput struct {
	JobID      utilities.ID
	Attempt    int
	LeaseOwner string
	LeaseToken string
	Now        time.Time
}

type CleanupRetryInput struct {
	CleanupLeaseInput
	// DueAt is when the worker asked to try again. Leave it zero to use CleanupBackoff.
	DueAt       time.Time
	ErrorCode   string
	ErrorDetail string
	Terminal    bool
}

type CleanupRepository interface {
	EnqueueCleanup(context.Context, CleanupEnqueueInput) (CleanupJob, error)
	ClaimCleanup(context.Context, CleanupClaimInput) (CleanupJob, string, error)
	CleanupKey(context.Context, CleanupLeaseInput) (string, error)
	CompleteCleanup(context.Context, CleanupLeaseInput) (CleanupJob, error)
	RetryCleanup(context.Context, CleanupRetryInput) (CleanupJob, error)
	RecoverExpiredCleanup(context.Context, time.Time, time.Time) ([]CleanupJob, error)
	ForgetDeletedPieces(context.Context, int32) (ForgottenPieces, error)
}

// ForgottenPieces counts the recording pieces whose records were removed after their files.
type ForgottenPieces struct {
	Recordings int
	Pieces     int64
}

func (s Service) EnqueueCleanup(ctx context.Context, input CleanupEnqueueInput) (CleanupJob, error) {
	if s.cleanup == nil {
		return CleanupJob{}, ErrArtifactRepository
	}
	if input.TenantID.IsZero() || input.RecordingID.IsZero() || input.ObjectKey == "" || input.DueAt.IsZero() || input.DueAt.After(time.Now().Add(24*time.Hour)) {
		return CleanupJob{}, ErrInvalidArtifact
	}
	if cleanupKindNeedsTranscript(input.ObjectKind) && input.TranscriptID.IsZero() {
		return CleanupJob{}, ErrInvalidArtifact
	}
	if !validCleanupObjectKind(input.ObjectKind) {
		return CleanupJob{}, ErrInvalidArtifact
	}
	return s.cleanup.EnqueueCleanup(ctx, input)
}

func cleanupKindNeedsTranscript(kind string) bool {
	return kind == "final_artifact" || kind == "temp_result"
}

func validCleanupObjectKind(kind string) bool {
	switch kind {
	case "final_artifact", "temp_result", "source_manifest", "source_chunk", "recording_source", "recording_delete":
		return true
	default:
		return false
	}
}

func (s Service) ClaimCleanup(ctx context.Context, input CleanupClaimInput) (CleanupJob, string, error) {
	if s.cleanup == nil {
		return CleanupJob{}, "", ErrArtifactRepository
	}
	if !(jobqueue.Lease{Owner: input.Owner, Duration: input.LeaseDuration}).Valid() {
		return CleanupJob{}, "", ErrInvalidLease
	}
	if input.Now.IsZero() {
		input.Now = time.Now()
	}
	return s.cleanup.ClaimCleanup(ctx, input)
}

func (s Service) CompleteCleanup(ctx context.Context, input CleanupLeaseInput) (CleanupJob, error) {
	if s.cleanup == nil {
		return CleanupJob{}, ErrArtifactRepository
	}
	return s.cleanup.CompleteCleanup(ctx, input)
}

func (s Service) CleanupKey(ctx context.Context, input CleanupLeaseInput) (string, error) {
	if s.cleanup == nil {
		return "", ErrArtifactRepository
	}
	return s.cleanup.CleanupKey(ctx, input)
}

func (s Service) RetryCleanup(ctx context.Context, input CleanupRetryInput) (CleanupJob, error) {
	if s.cleanup == nil {
		return CleanupJob{}, ErrArtifactRepository
	}
	return s.cleanup.RetryCleanup(ctx, input)
}

func (s Service) RecoverExpiredCleanup(ctx context.Context, now, dueAt time.Time) ([]CleanupJob, error) {
	if s.cleanup == nil {
		return nil, ErrArtifactRepository
	}
	return s.cleanup.RecoverExpiredCleanup(ctx, now, dueAt)
}

func (s Service) ForgetDeletedPieces(ctx context.Context, maxRecordings int32) (ForgottenPieces, error) {
	if s.cleanup == nil {
		return ForgottenPieces{}, ErrArtifactRepository
	}
	return s.cleanup.ForgetDeletedPieces(ctx, maxRecordings)
}
