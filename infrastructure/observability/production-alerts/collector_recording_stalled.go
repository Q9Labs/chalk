package main

import (
	"context"
	_ "embed"
	"errors"

	"github.com/jackc/pgx/v5"
)

//go:embed recording-stalled.sql
var recordingStalledSQL string

const ruleRecordingStalled = "recording-stalled"

// collectRecordingStalled lists the running classes that nothing records at the moment. Each has its own row, because the
// monitor notifies once per row and one alert must not hide the next class. The row with no Recording only says that the
// rule ran.
func collectRecordingStalled(ctx context.Context, tx pgx.Tx) ([]snapshot, error) {
	rows, err := tx.Query(ctx, recordingStalledSQL)
	if err != nil {
		return nil, errors.New("recording stalled query failed")
	}
	recordings, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errors.New("recording stalled query failed")
	}
	items := []snapshot{{Rule: ruleRecordingStalled}}
	for _, recording := range recordings {
		items = append(items, snapshot{Rule: ruleRecordingStalled, Tenant: recording, Value: 1})
	}
	return items, nil
}

func recordingStalledMessage() (headline, impact, next string) {
	return "A running class is not being recorded",
		"Ten attempts in a row stored nothing, and Chalk now tries again only once every five minutes until the class ends. What is said until one succeeds is not recorded.",
		"An engineer must find out now why the recorder stores nothing. The recording goes on by itself once an attempt succeeds."
}

const recordingStalledEngineers = "For engineers: recording-stalled; follow recording-stalled-runbook.md in infrastructure/observability/production-alerts."
