package postgres

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/capturesignaling"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/mediapublications"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type recordingCapturePlanQuerier interface {
	GetLatestRecordingCapturePlan(context.Context, pgtype.UUID) (sqlc.RecordingCapturePlan, error)
	GetRecordingCapturePlanSource(context.Context, sqlc.GetRecordingCapturePlanSourceParams) (sqlc.GetRecordingCapturePlanSourceRow, error)
	InsertRecordingCapturePlan(context.Context, sqlc.InsertRecordingCapturePlanParams) (sqlc.RecordingCapturePlan, error)
	LockRecordingCapturePlanHandle(context.Context, string) error
	LockRecordingCapturePlanJob(context.Context, pgtype.UUID) error
	GetRecordingCapturePlanForCommand(context.Context, sqlc.GetRecordingCapturePlanForCommandParams) (sqlc.RecordingCapturePlan, error)
	RetireRecordingCapturePublication(context.Context, sqlc.RetireRecordingCapturePublicationParams) (int64, error)
}

type RecordingCapturePlanRepository struct {
	queries    sqlc.Querier
	transactor recordingPipelineTransactor
	decorate   func(sqlc.Querier) sqlc.Querier
	now        func() time.Time
}

func NewRecordingCapturePlanRepositoryWithQueriesAndTransactor(
	queries sqlc.Querier,
	transactor recordingPipelineTransactor,
	decorate func(sqlc.Querier) sqlc.Querier,
) RecordingCapturePlanRepository {
	return RecordingCapturePlanRepository{queries: queries, transactor: transactor, decorate: decorate, now: time.Now}
}

// Reconcile answers with the plan the database describes now, storing it as a new revision when it changed. A
// recorder asks before it keeps each 20 ms of packets, 7.2 million times in the week to 22 December 2026, and
// nearly every answer is the plan it has, so that answer takes no transaction and no lock.
func (r RecordingCapturePlanRepository) Reconcile(ctx context.Context, input captureplan.WaitInput) (captureplan.Plan, error) {
	if r.queries == nil || r.transactor == nil {
		return captureplan.Plan{}, captureplan.ErrRepositoryUnavailable
	}
	if plan, unchanged := r.unchangedPlan(ctx, input); unchanged && plan.Revision() >= input.AfterRevision {
		if plan.Revision() == input.AfterRevision {
			return captureplan.Plan{}, captureplan.ErrNoChange
		}
		return plan, nil
	}
	transaction, err := r.transactor.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return captureplan.Plan{}, fmt.Errorf("begin capture plan reconciliation: %w", err)
	}
	defer transaction.Rollback(ctx)

	queries := sqlc.Querier(sqlc.New(transaction))
	if r.decorate != nil {
		queries = r.decorate(queries)
	}
	plan, err := r.reconcile(ctx, queries, input)
	if err != nil {
		return captureplan.Plan{}, err
	}
	if err := transaction.Commit(ctx); err != nil {
		return captureplan.Plan{}, fmt.Errorf("commit capture plan reconciliation: %w", err)
	}
	return plan, nil
}

// unchangedPlan is the newest stored plan when it still says what its source tables say. The source is read
// first, so a mute committed before the call is in it and never matches the plan from before that mute, and the
// plan is read second, so a revision stored in between is the one returned. Every other case, a failed read
// included, is false: the locked path reads again and answers it.
func (r RecordingCapturePlanRepository) unchangedPlan(ctx context.Context, input captureplan.WaitInput) (captureplan.Plan, bool) {
	source, err := r.queries.GetRecordingCapturePlanSource(ctx, capturePlanSourceParams(input))
	if err != nil {
		return captureplan.Plan{}, false
	}
	latest, err := r.queries.GetLatestRecordingCapturePlan(ctx, uuidString(string(input.PlanHandle)))
	if err != nil || validateStoredCapturePlan(latest, input) != nil {
		return captureplan.Plan{}, false
	}
	plan, err := buildRecordingCapturePlan(source, input, latest.Revision, r.now().UTC())
	if err != nil || !bytes.Equal(latest.PlanFingerprint, plan.FingerprintBytes()) {
		return captureplan.Plan{}, false
	}
	return plan, true
}

func capturePlanSourceParams(input captureplan.WaitInput) sqlc.GetRecordingCapturePlanSourceParams {
	return sqlc.GetRecordingCapturePlanSourceParams{
		JobID: uuid(input.JobID), AttemptCount: int32(input.AttemptCount),
		FencingGeneration: input.FencingGeneration, CaptureEpoch: int64(input.CaptureEpoch),
		EnvelopeDigest: input.EnvelopeDigest, LeaseToken: input.LeaseToken, LeaseOwner: input.LeaseOwner,
	}
}

// RetireGone fences the observed pull to its immutable plan, records only the
// matching publication references, and appends the replacement plan in one
// transaction. The retirement is Episode-scoped so later Capture epochs cannot
// rebuild the stale pull from an old provider observation.
func (r RecordingCapturePlanRepository) RetireGone(ctx context.Context, command capturesignaling.Command, gone []captureplane.CaptureTrack) (int, error) {
	if r.transactor == nil {
		return 0, captureplan.ErrRepositoryUnavailable
	}
	if len(gone) == 0 {
		return 0, nil
	}
	transaction, err := r.transactor.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return 0, fmt.Errorf("begin capture publication retirement: %w", err)
	}
	defer transaction.Rollback(ctx)
	queries := sqlc.Querier(sqlc.New(transaction))
	if r.decorate != nil {
		queries = r.decorate(queries)
	}
	issued, err := queries.GetRecordingCapturePlanForCommand(ctx, sqlc.GetRecordingCapturePlanForCommandParams{
		JobID: uuid(command.Authority.JobID), AttemptCount: int32(command.Authority.AttemptCount),
		FencingGeneration: command.Authority.FencingGeneration, CaptureEpoch: int64(command.Authority.CaptureEpoch),
		Revision: int64(command.Identity.PlanRevision), EnvelopeDigest: command.Authority.EnvelopeDigest,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, captureplan.ErrPlanAuthorityMismatch
	}
	if err != nil {
		return 0, fmt.Errorf("read issued capture plan: %w", err)
	}
	handle := utilities.IDFromBytes(issued.PlanHandle.Bytes).String()
	if err := queries.LockRecordingCapturePlanHandle(ctx, handle); err != nil {
		return 0, fmt.Errorf("lock capture plan handle: %w", err)
	}
	input := captureplan.NewWaitInput(captureplan.PlanAuthority{
		PlanHandle: captureplan.PlanHandle(handle), TenantID: command.Authority.TenantID,
		SpaceID: command.Authority.SpaceID, EpisodeID: command.Authority.EpisodeID,
		RecordingID: command.Authority.RecordingID, JobID: command.Authority.JobID,
		AttemptCount: command.Authority.AttemptCount, FencingGeneration: command.Authority.FencingGeneration,
		CaptureEpoch: command.Authority.CaptureEpoch, EnvelopeDigest: command.Authority.EnvelopeDigest,
	}, captureplan.WorkerLease{Owner: command.Lease.Owner, Token: command.Lease.Token, ExpiresAt: command.Lease.ExpiresAt}, 0, captureplan.MinimumWait)
	if err := validateStoredCapturePlan(issued, input); err != nil {
		return 0, err
	}
	plan, err := captureplan.DecodePlan(issued.PlanBytes, fmt.Sprintf("%x", issued.PlanFingerprint))
	if err != nil {
		return 0, err
	}
	issuedTracks := plan.Tracks()
	retired := 0
	for _, missing := range gone {
		var publication captureplan.PublicationReference
		for _, track := range issuedTracks {
			if track.ParticipantID == missing.ParticipantID && track.ParticipantGeneration == missing.ParticipantGeneration &&
				track.Source == missing.Source && track.Kind == missing.Kind && track.OwnerReference == missing.OwnerReference &&
				track.TrackReference == missing.TrackReference && track.RequestedLayer == missing.RequestedLayer {
				publication = track.PublicationReference
				break
			}
		}
		if publication == "" {
			return 0, captureplan.ErrInvalidTrack
		}
		count, err := queries.RetireRecordingCapturePublication(ctx, sqlc.RetireRecordingCapturePublicationParams{
			TenantID: uuid(input.TenantID), EpisodeID: uuid(input.EpisodeID), PublicationID: string(publication),
		})
		if err != nil {
			return 0, fmt.Errorf("retire capture publication: %w", err)
		}
		retired += int(count)
	}
	if retired > 0 {
		if _, err := r.reconcile(ctx, queries, input); err != nil && !errors.Is(err, captureplan.ErrNoChange) {
			return 0, err
		}
	}
	if err := transaction.Commit(ctx); err != nil {
		return 0, fmt.Errorf("commit capture publication retirement: %w", err)
	}
	return retired, nil
}

func (r RecordingCapturePlanRepository) reconcile(ctx context.Context, queries recordingCapturePlanQuerier, input captureplan.WaitInput) (captureplan.Plan, error) {
	if err := queries.LockRecordingCapturePlanHandle(ctx, string(input.PlanHandle)); err != nil {
		return captureplan.Plan{}, fmt.Errorf("lock capture plan handle: %w", err)
	}
	// The job row stays locked until the plan is stored, so the lease cannot end under it.
	if err := queries.LockRecordingCapturePlanJob(ctx, uuid(input.JobID)); err != nil {
		return captureplan.Plan{}, fmt.Errorf("lock capture plan job: %w", err)
	}
	source, err := queries.GetRecordingCapturePlanSource(ctx, capturePlanSourceParams(input))
	if errors.Is(err, pgx.ErrNoRows) {
		return captureplan.Plan{}, captureplan.ErrPlanAuthorityMismatch
	}
	if err != nil {
		return captureplan.Plan{}, fmt.Errorf("read capture plan source: %w", err)
	}

	latest, latestErr := queries.GetLatestRecordingCapturePlan(ctx, uuidString(string(input.PlanHandle)))
	if latestErr != nil && !errors.Is(latestErr, pgx.ErrNoRows) {
		return captureplan.Plan{}, fmt.Errorf("read latest capture plan: %w", latestErr)
	}
	if latestErr == nil {
		if err := validateStoredCapturePlan(latest, input); err != nil {
			return captureplan.Plan{}, err
		}
	}
	if (latestErr == nil && input.AfterRevision > captureplane.PlanRevision(latest.Revision)) ||
		(latestErr != nil && input.AfterRevision > 0) {
		return captureplan.Plan{}, captureplan.ErrStalePlan
	}

	revision := int64(1)
	if latestErr == nil {
		revision = latest.Revision
	}
	now := r.now().UTC()
	plan, err := buildRecordingCapturePlan(source, input, revision, now)
	if err != nil {
		return captureplan.Plan{}, err
	}
	if latestErr == nil && bytes.Equal(latest.PlanFingerprint, plan.FingerprintBytes()) {
		if plan.Revision() <= input.AfterRevision {
			return captureplan.Plan{}, captureplan.ErrNoChange
		}
		return plan, nil
	}
	if latestErr == nil {
		if latest.Revision == math.MaxInt64 {
			return captureplan.Plan{}, captureplan.ErrInvalidPlan
		}
		revision = latest.Revision + 1
		plan, err = buildRecordingCapturePlan(source, input, revision, now)
		if err != nil {
			return captureplan.Plan{}, err
		}
	}

	inserted, err := queries.InsertRecordingCapturePlan(ctx, sqlc.InsertRecordingCapturePlanParams{
		PlanHandle: uuidString(string(input.PlanHandle)), Revision: revision,
		JobID: uuid(input.JobID), AttemptCount: int32(input.AttemptCount),
		FencingGeneration: input.FencingGeneration, CaptureEpoch: int64(input.CaptureEpoch),
		EnvelopeDigest: input.EnvelopeDigest, TenantID: uuid(input.TenantID), SpaceID: uuid(input.SpaceID),
		EpisodeID: uuid(input.EpisodeID), RecordingID: uuid(input.RecordingID),
		EpisodeControlRevision: plan.Cursors().EpisodeControlRevision,
		ProviderIncarnation:    plan.Cursors().ProviderIncarnation, ProviderSequence: plan.Cursors().ProviderSequence,
		PlanSchemaVersion: captureplan.SchemaVersion, PlanBytes: plan.CanonicalJSON(),
		PlanFingerprint: plan.FingerprintBytes(), EffectiveDeadlineAt: timestamptzValue(plan.EffectiveDeadline()),
	})
	if err != nil {
		return captureplan.Plan{}, fmt.Errorf("append capture plan: %w", err)
	}
	if !bytes.Equal(inserted.PlanFingerprint, plan.FingerprintBytes()) || !bytes.Equal(inserted.PlanBytes, plan.CanonicalJSON()) {
		return captureplan.Plan{}, captureplan.ErrInvalidPlan
	}
	return plan, nil
}

type foldedCapturePlanState struct {
	ControlRevision int64                          `json:"control_revision"`
	Status          string                         `json:"status"`
	Participants    []foldedCapturePlanParticipant `json:"participants"`
}

type foldedCapturePlanParticipant struct {
	ParticipantID     string `json:"participant_id"`
	DisplayName       string `json:"display_name"`
	AdmissionRevision int64  `json:"admission_revision"`
}

type persistedCapturePlanParticipant struct {
	ParticipantID string `json:"participant_id"`
	Generation    int64  `json:"generation"`
	Status        string `json:"status"`
}

type persistedCapturePlanPublication struct {
	ParticipantID string                       `json:"participant_id"`
	Source        mediaplane.PublicationSource `json:"source"`
	Enabled       bool                         `json:"enabled"`
	PublicationID *string                      `json:"publication_id"`
	// Held marks a microphone its owner muted in place. The observation lists it until Sync's pause removes it from the capture query.
	Held bool `json:"held"`
}

func buildRecordingCapturePlan(source sqlc.GetRecordingCapturePlanSourceRow, input captureplan.WaitInput, revision int64, now time.Time) (captureplan.Plan, error) {
	envelope, err := recordingpipeline.DecodeRecorderJobEnvelope(source.EnvelopeBytes, source.EnvelopeDigest)
	if err != nil {
		return captureplan.Plan{}, fmt.Errorf("decode capture plan authority: %w", err)
	}
	if err := validateCapturePlanEnvelope(source, input, envelope); err != nil {
		return captureplan.Plan{}, err
	}

	var folded foldedCapturePlanState
	if err := json.Unmarshal(source.EpisodeFoldedState, &folded); err != nil {
		return captureplan.Plan{}, fmt.Errorf("decode capture plan folded state: %w", captureplan.ErrInvalidPlan)
	}
	stoppedEpisode := folded.Status == "ended" && source.StopRequestedAt.Valid
	if folded.ControlRevision != source.EpisodeControlRevision || (folded.Status != "active" && !stoppedEpisode) {
		return captureplan.Plan{}, fmt.Errorf("capture plan folded state is neither active nor durably stopped: %w", captureplan.ErrInvalidPlan)
	}
	var persistedParticipants []persistedCapturePlanParticipant
	if err := strictCapturePlanJSON(source.EpisodeParticipants, &persistedParticipants); err != nil {
		return captureplan.Plan{}, fmt.Errorf("decode capture plan participants: %w", captureplan.ErrInvalidPlan)
	}
	participants, participantGenerations, err := capturePlanParticipants(folded.Participants, persistedParticipants)
	if err != nil {
		return captureplan.Plan{}, err
	}
	var publications []persistedCapturePlanPublication
	if err := strictCapturePlanJSON(source.ProviderPublications, &publications); err != nil {
		return captureplan.Plan{}, fmt.Errorf("decode capture plan publications: %w", captureplan.ErrInvalidPlan)
	}
	tracks, err := capturePlanTracks(publications, participantGenerations)
	if err != nil {
		return captureplan.Plan{}, err
	}

	signedDeadline, err := time.Parse(time.RFC3339Nano, envelope.HardDeadline)
	effectiveDeadline := timestamp(source.EndsAt)
	if err != nil || effectiveDeadline.Before(signedDeadline) {
		return captureplan.Plan{}, fmt.Errorf("capture plan deadline does not match reservation: %w", captureplan.ErrInvalidPlan)
	}
	stopState, stopRequestedAt := captureplan.StopStateRunning, time.Time{} // the reservation's end moves later when the call is extended
	if source.StopRequestedAt.Valid {
		stopState = captureplan.StopStateRequested
		stopRequestedAt = timestamp(source.StopRequestedAt)
	} else if !now.Before(effectiveDeadline) {
		stopState = captureplan.StopStateRequested
		stopRequestedAt = effectiveDeadline
	}

	return captureplan.NewPlan(captureplan.PlanInput{
		Authority: captureplan.PlanAuthority{
			PlanHandle: captureplan.PlanHandle(envelope.PlanHandle), TenantID: input.TenantID,
			SpaceID: input.SpaceID, EpisodeID: input.EpisodeID, RecordingID: input.RecordingID,
			JobID: input.JobID, AttemptCount: input.AttemptCount, FencingGeneration: input.FencingGeneration,
			CaptureEpoch: input.CaptureEpoch, EnvelopeDigest: input.EnvelopeDigest,
		},
		Revision: captureplane.PlanRevision(revision),
		Cursors: captureplan.PlanCursors{
			EpisodeControlRevision: source.EpisodeControlRevision,
			ProviderIncarnation:    source.ProviderIncarnation, ProviderSequence: source.ProviderSequence,
		},
		LayoutProfile:    captureplan.LayoutProfile(envelope.LayoutProfile),
		ParticipantLimit: envelope.ParticipantLimit, InputBitrateBPS: envelope.InputBitrateBPS,
		EffectiveDeadline: effectiveDeadline, StopState: stopState, StopRequestedAt: stopRequestedAt,
		Participants: participants, Tracks: tracks,
	})
}

func validateCapturePlanEnvelope(source sqlc.GetRecordingCapturePlanSourceRow, input captureplan.WaitInput, envelope recordingpipeline.RecorderJobEnvelope) error {
	if envelope.Kind != recordingpipeline.JobKindCapture || envelope.PlanHandle != string(input.PlanHandle) ||
		envelope.TenantID != input.TenantID.String() || envelope.SpaceID != input.SpaceID.String() ||
		envelope.EpisodeID != input.EpisodeID.String() || envelope.RecordingID != input.RecordingID.String() ||
		envelope.JobID != input.JobID.String() || envelope.AttemptCount != input.AttemptCount ||
		envelope.FencingGeneration != input.FencingGeneration || envelope.CaptureEpoch != int64(input.CaptureEpoch) ||
		utilities.IDFromBytes(source.JobID.Bytes) != input.JobID || utilities.IDFromBytes(source.TenantID.Bytes) != input.TenantID ||
		utilities.IDFromBytes(source.SpaceID.Bytes) != input.SpaceID || utilities.IDFromBytes(source.EpisodeID.Bytes) != input.EpisodeID ||
		utilities.IDFromBytes(source.RecordingID.Bytes) != input.RecordingID || !bytes.Equal(source.EnvelopeDigest, input.EnvelopeDigest) {
		return captureplan.ErrPlanAuthorityMismatch
	}
	return nil
}

func capturePlanParticipants(folded []foldedCapturePlanParticipant, persisted []persistedCapturePlanParticipant) ([]captureplan.ParticipantSnapshot, map[utilities.ID]int64, error) {
	persistedByID := make(map[utilities.ID]persistedCapturePlanParticipant, len(persisted))
	for _, participant := range persisted {
		id, err := utilities.ParseID(participant.ParticipantID)
		if err != nil || participant.Generation <= 0 || (participant.Status != "active" && participant.Status != "leaving") {
			return nil, nil, fmt.Errorf("invalid persisted capture participant: %w", captureplan.ErrInvalidParticipant)
		}
		if _, exists := persistedByID[id]; exists {
			return nil, nil, fmt.Errorf("duplicate persisted capture participant: %w", captureplan.ErrInvalidParticipant)
		}
		persistedByID[id] = participant
	}
	result := make([]captureplan.ParticipantSnapshot, 0, len(folded))
	generations := make(map[utilities.ID]int64, len(folded))
	for _, participant := range folded {
		id, err := utilities.ParseID(participant.ParticipantID)
		persistedParticipant, exists := persistedByID[id]
		if err != nil || !exists {
			return nil, nil, fmt.Errorf("capture participant is missing from durable lifecycle: %w", captureplan.ErrInvalidParticipant)
		}
		result = append(result, captureplan.ParticipantSnapshot{
			ID: id, Generation: persistedParticipant.Generation, DisplayName: participant.DisplayName,
			JoinOrdinal: participant.AdmissionRevision, Lifecycle: captureplan.ParticipantActive,
		})
		generations[id] = persistedParticipant.Generation
		delete(persistedByID, id)
	}
	if len(persistedByID) != 0 {
		return nil, nil, fmt.Errorf("durable capture participants diverge from folded state: %w", captureplan.ErrInvalidParticipant)
	}
	return result, generations, nil
}

func capturePlanTracks(publications []persistedCapturePlanPublication, participantGenerations map[utilities.ID]int64) ([]captureplan.TrackSnapshot, error) {
	tracks := make([]captureplan.TrackSnapshot, 0, len(publications))
	for _, publication := range publications {
		// Shared tab audio is not part of the recording format yet.
		if publication.Source == mediaplane.SourceScreenAudio {
			continue
		}
		if publication.Enabled && publication.PublicationID == nil {
			return nil, fmt.Errorf("invalid capture publication identity: %w", captureplan.ErrInvalidTrack)
		}
		if !publication.Enabled {
			continue
		}
		participantID, err := utilities.ParseID(publication.ParticipantID)
		if err != nil {
			return nil, fmt.Errorf("invalid capture publication identity: %w", captureplan.ErrInvalidTrack)
		}
		generation, participantExists := participantGenerations[participantID]
		// Provider observations can precede admission or outlive departure.
		// Only the current participant snapshot authorizes a capture track.
		if !participantExists {
			continue
		}
		reference, err := mediapublications.ParseReference(*publication.PublicationID)
		if err != nil || !reference.HasMID || !reference.HasParticipantGeneration || reference.ParticipantGeneration != generation {
			return nil, fmt.Errorf("invalid capture publication reference: %w", captureplan.ErrInvalidTrack)
		}
		ownerReference, ownerErr := captureplane.NewProviderReference(reference.ConnectionID)
		trackReference, trackErr := captureplane.NewProviderReference(reference.TrackName)
		ownerMID, midErr := captureplane.NewProviderReference(reference.MID)
		kind, kindErr := capturePlanTrackKind(string(publication.Source))
		if ownerErr != nil || trackErr != nil || midErr != nil || kindErr != nil {
			return nil, fmt.Errorf("invalid capture provider track: %w", captureplan.ErrInvalidTrack)
		}
		tracks = append(tracks, captureplan.TrackSnapshot{
			ParticipantID: participantID, ParticipantGeneration: generation,
			Source: captureplane.TrackSource(publication.Source), Kind: kind,
			OwnerReference: ownerReference, TrackReference: trackReference, OwnerMID: ownerMID,
			PublicationReference: captureplan.PublicationReference(*publication.PublicationID),
			RequestedLayer:       captureplane.TrackLayerAuto,
		})
	}
	return tracks, nil
}

func capturePlanTrackKind(source string) (captureplane.TrackKind, error) {
	switch captureplane.TrackSource(source) {
	case captureplane.TrackSourceMicrophone:
		return captureplane.TrackKindAudio, nil
	case captureplane.TrackSourceCamera, captureplane.TrackSourceScreen:
		return captureplane.TrackKindVideo, nil
	default:
		return "", captureplan.ErrInvalidTrack
	}
}

func validateStoredCapturePlan(plan sqlc.RecordingCapturePlan, input captureplan.WaitInput) error {
	if utilities.IDFromBytes(plan.PlanHandle.Bytes).String() != string(input.PlanHandle) ||
		utilities.IDFromBytes(plan.JobID.Bytes) != input.JobID || plan.AttemptCount != int32(input.AttemptCount) ||
		plan.FencingGeneration != input.FencingGeneration || plan.CaptureEpoch != int64(input.CaptureEpoch) ||
		utilities.IDFromBytes(plan.TenantID.Bytes) != input.TenantID || utilities.IDFromBytes(plan.SpaceID.Bytes) != input.SpaceID ||
		utilities.IDFromBytes(plan.EpisodeID.Bytes) != input.EpisodeID || utilities.IDFromBytes(plan.RecordingID.Bytes) != input.RecordingID ||
		!bytes.Equal(plan.EnvelopeDigest, input.EnvelopeDigest) {
		return captureplan.ErrPlanAuthorityMismatch
	}
	fingerprint := sha256.Sum256(plan.PlanBytes)
	if !bytes.Equal(fingerprint[:], plan.PlanFingerprint) || plan.PlanSchemaVersion != captureplan.SchemaVersion {
		return captureplan.ErrInvalidPlan
	}
	return nil
}

func strictCapturePlanJSON[T any](payload []byte, destination *T) error {
	decoder := json.NewDecoder(bytes.NewReader(payload))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(destination); err != nil {
		return err
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return errors.New("capture plan JSON contains trailing data")
	}
	return nil
}

func uuidString(value string) pgtype.UUID {
	id, err := utilities.ParseID(value)
	if err != nil {
		return pgtype.UUID{}
	}
	return uuid(id)
}
