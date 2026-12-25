package recordingpipeline

import (
	"context"
	"errors"

	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

var (
	ErrCompletionRecoveryUnavailable      = errors.New("recording completion recovery unavailable")
	ErrCompletionRecoveryAlreadyRequested = errors.New("recording completion recovery already requested")
)

// CompletionRecoveryRefusedError names the rule that refused a recovery. The rules are in docs/recording/completion-recovery.md.
type CompletionRecoveryRefusedError struct {
	Rule  string
	Cause error
}

func (e CompletionRecoveryRefusedError) Error() string {
	return "refused by rule " + e.Rule + ": " + e.Cause.Error()
}

func (e CompletionRecoveryRefusedError) Unwrap() error { return e.Cause }

type CompletionRecoveryInput struct {
	TenantID    utilities.ID
	RecordingID utilities.ID
	RequestID   utilities.ID
	Operator    string
	Reason      string
}

type CompletionRecoveryObjects interface {
	InspectObject(context.Context, string) (objectstorage.ObjectFacts, error)
}
