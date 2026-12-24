package main

import (
	"context"
	_ "embed"
	"errors"

	"github.com/jackc/pgx/v5"
)

//go:embed recording-finish.sql
var recordingFinishSQL string

const ruleRecordingFinish = "recording-finish"

// collectRecordingFinish counts the Recordings that stopped long ago and are still not finished.
func collectRecordingFinish(ctx context.Context, tx pgx.Tx) (snapshot, error) {
	item := snapshot{Rule: ruleRecordingFinish}
	if err := tx.QueryRow(ctx, recordingFinishSQL).Scan(&item.Value); err != nil {
		return snapshot{}, errors.New("recording finish query failed")
	}
	return item, nil
}

func recordingFinishMessage() (headline, impact, next string) {
	return "A class recording has not finished 15 minutes after the class stopped",
		"The recorded pieces are stored, but there is no video or transcript yet. Chalk keeps trying to finish it for 24 hours after the stop, then the Recording fails.",
		"An engineer must find out now why it does not finish. The video follows by itself once a try succeeds."
}

const recordingFinishEngineers = "For engineers: recording-finish; follow recording-finish-runbook.md in infrastructure/observability/production-alerts."
