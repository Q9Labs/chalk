package webhooks

import (
	"errors"
	"strings"
	"time"
)

func validateArtifactTransition(eventName EventName, status string, startedAt, completedAt, failedAt, deletedAt *time.Time, failure *ArtifactFailure) error {
	if !validArtifactTransitionShape(eventName, status, startedAt, completedAt, failedAt, deletedAt) {
		return errors.New("artifact event status does not match transition")
	}
	return validateArtifactStatusSnapshot(status, completedAt, failedAt, deletedAt, failure)
}

func validArtifactTransitionShape(eventName EventName, status string, startedAt, completedAt, failedAt, deletedAt *time.Time) bool {
	return strings.HasSuffix(string(eventName), "."+status) &&
		!zeroTime(startedAt) &&
		!nonNilZeroTime(completedAt) &&
		!nonNilZeroTime(failedAt) &&
		!nonNilZeroTime(deletedAt)
}

func validateArtifactStatusSnapshot(status string, completedAt, failedAt, deletedAt *time.Time, failure *ArtifactFailure) error {
	switch status {
	case "started":
		return validateStartedArtifactSnapshot(completedAt, failedAt, failure)
	case "completed":
		return validateCompletedArtifactSnapshot(completedAt, failedAt, failure)
	case "failed":
		return validateFailedArtifactSnapshot(completedAt, failedAt, failure)
	case "deleted":
		return validateDeletedArtifactSnapshot(deletedAt, failure)
	default:
		return errors.New("invalid artifact status")
	}
}

func validateStartedArtifactSnapshot(completedAt, failedAt *time.Time, failure *ArtifactFailure) error {
	if completedAt != nil || failedAt != nil || failure != nil {
		return errors.New("invalid started artifact snapshot")
	}
	return nil
}

func validateCompletedArtifactSnapshot(completedAt, failedAt *time.Time, failure *ArtifactFailure) error {
	if zeroTime(completedAt) || failedAt != nil || failure != nil {
		return errors.New("invalid completed artifact snapshot")
	}
	return nil
}

func validateFailedArtifactSnapshot(completedAt, failedAt *time.Time, failure *ArtifactFailure) error {
	if zeroTime(failedAt) || completedAt != nil || failure == nil || len(failure.Code) < 1 || len(failure.Code) > 96 {
		return errors.New("invalid failed artifact snapshot")
	}
	return nil
}

func validateDeletedArtifactSnapshot(deletedAt *time.Time, failure *ArtifactFailure) error {
	if zeroTime(deletedAt) || failure != nil {
		return errors.New("invalid deleted artifact snapshot")
	}
	return nil
}

func nonNilZeroTime(value *time.Time) bool { return value != nil && value.IsZero() }
