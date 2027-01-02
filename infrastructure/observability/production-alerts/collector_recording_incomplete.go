package main

import (
	"context"
	_ "embed"
	"errors"

	"github.com/jackc/pgx/v5"
)

//go:embed recording-incomplete.sql
var recordingIncompleteSQL string

const (
	ruleRecordingIncomplete = "recording-incomplete"
	ruleRecordingNearLimit  = "recording-near-limit"
)

// collectRecordingIncomplete lists the Recordings whose video lost something, and those near a limit. As with stalled
// Recordings, each has its own row, and the rows with no Recording only say that the rules ran.
func collectRecordingIncomplete(ctx context.Context, tx pgx.Tx) ([]snapshot, error) {
	rows, err := tx.Query(ctx, recordingIncompleteSQL)
	if err != nil {
		return nil, errors.New("recording incomplete query failed")
	}
	items := []snapshot{{Rule: ruleRecordingIncomplete}, {Rule: ruleRecordingNearLimit}}
	var recording string
	var lost, near bool
	if _, err := pgx.ForEachRow(rows, []any{&recording, &lost, &near}, func() error {
		if lost {
			items = append(items, snapshot{Rule: ruleRecordingIncomplete, Tenant: recording, Value: 1})
		}
		if near {
			items = append(items, snapshot{Rule: ruleRecordingNearLimit, Tenant: recording, Value: 1})
		}
		return nil
	}); err != nil {
		return nil, errors.New("recording incomplete query failed")
	}
	return items, nil
}

func recordingIncompleteMessage() (headline, impact, next string) {
	return "A class video is missing something that was shown",
		"Chalk could not save a page turn, writing, a card or pointing for the video, or the video reached a limit. The class itself and its sound are not affected.",
		"An engineer should find out what was lost. While the class is recorded, Chalk corrects the picture within about a minute, unless a limit was reached."
}

func recordingNearLimitMessage() (headline, impact, next string) {
	return "A class video is close to a limit",
		"The video has used 80 percent of what Chalk keeps for one class. Nothing is missing yet. Past the limit, the video leaves things out.",
		"An engineer should check whether the class is unusual or the limit is too low."
}

const recordingIncompleteEngineers = "; follow recording-incomplete-runbook.md in infrastructure/observability/production-alerts."
