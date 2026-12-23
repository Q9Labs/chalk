package main

import (
	"context"
	_ "embed"
	"errors"

	"github.com/jackc/pgx/v5"
)

//go:embed recording-waiting.sql
var recordingWaitingSQL string

const (
	ruleRecordingWaiting = "recording-waiting"
	ruleRecordingRefused = "recording-refused"
)

// collectRecordingWaiting counts the running classes no recorder has taken and the classes refused a recording.
func collectRecordingWaiting(ctx context.Context, tx pgx.Tx) ([]snapshot, error) {
	waiting, refused := snapshot{Rule: ruleRecordingWaiting}, snapshot{Rule: ruleRecordingRefused}
	if err := tx.QueryRow(ctx, recordingWaitingSQL).Scan(&waiting.Value, &refused.Value); err != nil {
		return nil, errors.New("recording waiting query failed")
	}
	return []snapshot{waiting, refused}, nil
}

func recordingWaitingMessage() (headline, impact, next string) {
	return "A running class is not being recorded, because no recorder has taken it",
		"The class asked for a recording more than 3 minutes ago and is still waiting. What is said until a recorder comes is not recorded.",
		"An engineer must free or add recorders now. The recording starts by itself once a recorder is free."
}

func recordingRefusedMessage() (headline, impact, next string) {
	return "A class was refused its recording",
		"Too many recordings already ran or waited in the last 15 minutes, so this class is not recorded and will not be unless somebody starts the recording again.",
		"An engineer must find out now why so many recordings are open. Once there is room, a host can start the recording again."
}

const recordingWaitingEngineers = "; follow recording-waiting-runbook.md in infrastructure/observability/production-alerts."
