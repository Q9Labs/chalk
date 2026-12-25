package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/captureplan"
)

// Held returns the plan the worker says it has, which is the stored revision it asks to be told changes after.
func (r RecordingCapturePlanRepository) Held(ctx context.Context, input captureplan.WaitInput) (captureplan.Plan, error) {
	stored, err := r.queries.GetRecordingCapturePlanForCommand(ctx, sqlc.GetRecordingCapturePlanForCommandParams{
		JobID: uuid(input.JobID), AttemptCount: int32(input.AttemptCount), FencingGeneration: input.FencingGeneration,
		CaptureEpoch: int64(input.CaptureEpoch), Revision: int64(input.AfterRevision), EnvelopeDigest: input.EnvelopeDigest,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return captureplan.Plan{}, captureplan.ErrStalePlan
	}
	if err != nil {
		return captureplan.Plan{}, fmt.Errorf("read held capture plan: %w", err)
	}
	if err := validateStoredCapturePlan(stored, input); err != nil {
		return captureplan.Plan{}, err
	}
	return captureplan.DecodePlan(stored.PlanBytes, fmt.Sprintf("%x", stored.PlanFingerprint))
}

type heldCaptureTrack struct {
	PublicationID string `json:"publication_id"`
	ParticipantID string `json:"participant_id"`
	Source        string `json:"source"`
}

// EndedAgo reads how long ago each of held's removed tracks stopped being allowed, by the database's own clock. It runs
// only when a plan changed, so its cost is that of the changes in a call and not of the time it is recorded.
func (r RecordingCapturePlanRepository) EndedAgo(ctx context.Context, held captureplan.Plan, removed []captureplan.TrackSnapshot, stopped bool) (map[captureplan.PublicationReference]time.Duration, error) {
	tracks := make([]heldCaptureTrack, len(removed))
	for i, track := range removed {
		tracks[i] = heldCaptureTrack{PublicationID: string(track.PublicationReference), ParticipantID: track.ParticipantID.String(), Source: string(track.Source)}
	}
	encoded, err := json.Marshal(tracks)
	if err != nil {
		return nil, fmt.Errorf("encode held capture tracks: %w", err)
	}
	authority := held.Authority()
	rows, err := r.queries.ListRecordingCaptureTrackEndings(ctx, sqlc.ListRecordingCaptureTrackEndingsParams{
		TenantID: uuid(authority.TenantID), EpisodeID: uuid(authority.EpisodeID), RecordingID: uuid(authority.RecordingID),
		ProviderIncarnation: held.Cursors().ProviderIncarnation, ProviderSequence: held.Cursors().ProviderSequence,
		Held: encoded, Stopped: stopped,
	})
	if err != nil {
		return nil, fmt.Errorf("read when capture tracks ended: %w", err)
	}
	ages := make(map[captureplan.PublicationReference]time.Duration, len(rows))
	for _, row := range rows {
		ages[captureplan.PublicationReference(row.PublicationID)] = time.Duration(row.EndedMicrosecondsAgo) * time.Microsecond
	}
	return ages, nil
}
