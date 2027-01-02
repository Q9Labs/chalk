package providerbridge

import (
	"context"
	"errors"
	"log/slog"
	"sort"
	"sync"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/mediapublications"
	"github.com/q9labs/chalk/apps/api/internal/provideroperations"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/tenantlimits"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type TrackCloser interface {
	CloseTracks(context.Context, mediaplane.CloseTracksRequest) (mediaplane.CloseTracksResponse, error)
}

// RecordingController owns the Chalk Recording aggregate. The SFU executor
// only dispatches the durable effect; it does not allocate a competing
// Recording identity or perform media capture.
type RecordingController interface {
	Start(context.Context, provideroperations.OperationInput) error
	Stop(context.Context, provideroperations.OperationInput) error
}

const (
	providerCloseFanOut = 8
	// Keep provider closes below Sync's 30 s request timeout to leave time to record closures and respond.
	providerCloseBudget = 20 * time.Second
)

// EpisodeProviders reads the provider and node frozen into an Episode's binding.
// An empty provider marks a historical Episode without a binding.
type EpisodeProviders interface {
	BindingOf(ctx context.Context, tenantID, episodeID utilities.ID) (provider, node string, generation int64, err error)
}

// ChalkNode is the Chalk SFU node's control surface: it grants and revokes sources,
// closes tracks, ends one Participant's session and ends the Episode's sessions and reservations.
type ChalkNode interface {
	TrackCloser
	EndEpisodeSessions(context.Context, mediaplane.EndEpisodeInput) ([]mediaplane.SessionOutcome, error)
	ControlSources(context.Context, mediaplane.ControlSourcesInput) ([]mediaplane.SourceControlResult, error)
	// CloseParticipant closes the Participant's session at the scope's generation or an older one
	// and refuses a later create at those. It succeeds when there is none, and returns
	// ErrUnsupportedOperation from a node too old to do it.
	CloseParticipant(context.Context, mediaplane.Scope) error
}

// ChalkNodes returns the control surface of the SFU node an Episode is bound to, issued under the
// binding's generation, so the node refuses it once the Episode is retired above that generation.
type ChalkNodes func(node string, generation int64) (ChalkNode, error)

// ChalkNodesOf adapts a fleet's per-allocation constructor. It is the one place production builds
// ChalkNodes, so every control and lease renewal names the binding's generation. A failed lookup
// returns a nil ChalkNode, not a typed nil inside the interface.
func ChalkNodesOf[A ChalkNode](allocation func(node string, generation int64) (A, error)) ChalkNodes {
	return func(node string, generation int64) (ChalkNode, error) {
		adapter, err := allocation(node, generation)
		if err != nil {
			return nil, err
		}
		return adapter, nil
	}
}

type SFUExecutor struct {
	publications mediapublications.Registry
	tracks       TrackCloser
	recording    RecordingController
	episodes     EpisodeProviders
	chalk        ChalkNodes
	closeBudget  time.Duration
	// retired ends an Episode on the allocations it moved away from.
	retired func(ctx context.Context, tenantID, episodeID utilities.ID) error
}

// WithRetiredAllocations makes the end of an Episode also clean up the allocations that
// whole-Episode recovery left, which the Episode's current binding no longer names.
func (e SFUExecutor) WithRetiredAllocations(retired func(ctx context.Context, tenantID, episodeID utilities.ID) error) SFUExecutor {
	e.retired = retired
	return e
}

// WithChalkSFU makes grants and cleanup follow the Episode's node binding.
func (e SFUExecutor) WithChalkSFU(episodes EpisodeProviders, chalk ChalkNodes) SFUExecutor {
	e.episodes = episodes
	e.chalk = chalk
	return e
}

func NewSFUExecutor(publications mediapublications.Registry, tracks TrackCloser, recording ...RecordingController) SFUExecutor {
	var controller RecordingController
	if len(recording) > 0 {
		controller = recording[0]
	}
	return SFUExecutor{publications: publications, tracks: tracks, recording: controller}
}

func (e SFUExecutor) Dispatch(ctx context.Context, input provideroperations.OperationInput) ExecutionResult {
	return e.execute(ctx, input)
}

func (e SFUExecutor) Reconcile(ctx context.Context, input provideroperations.OperationInput) ExecutionResult {
	return e.execute(ctx, input)
}

func (e SFUExecutor) execute(ctx context.Context, input provideroperations.OperationInput) ExecutionResult {
	switch input.Effect {
	case provideroperations.EffectGrantPublication:
		if input.ParticipantGeneration <= 0 {
			return ExecutionResult{Outcome: provideroperations.OutcomeTerminalFailure, Reason: "participant_generation_required"}
		}
		return e.resumePublication(ctx, input)
	case provideroperations.EffectRevokePublication, provideroperations.EffectRemoveParticipant:
		if input.ParticipantGeneration <= 0 {
			return ExecutionResult{Outcome: provideroperations.OutcomeTerminalFailure, Reason: "participant_generation_required"}
		}
	case provideroperations.EffectEndEpisode:
	case provideroperations.EffectStartRecording:
		if input.RecordingID.IsZero() {
			return ExecutionResult{Outcome: provideroperations.OutcomeTerminalFailure, Reason: "recording_id_required"}
		}
		if e.recording == nil {
			return ExecutionResult{Outcome: provideroperations.OutcomeRetryableFailure, Reason: "recording_controller_unavailable"}
		}
		if err := e.recording.Start(ctx, input); err != nil {
			return recordingExecutionFailure(err)
		}
		return ExecutionResult{Outcome: provideroperations.OutcomeConfirmed}
	case provideroperations.EffectStopRecording:
		if input.RecordingID.IsZero() {
			return ExecutionResult{Outcome: provideroperations.OutcomeTerminalFailure, Reason: "recording_id_required"}
		}
		if e.recording == nil {
			return ExecutionResult{Outcome: provideroperations.OutcomeRetryableFailure, Reason: "recording_controller_unavailable"}
		}
		if err := e.recording.Stop(ctx, input); err != nil {
			return recordingExecutionFailure(err)
		}
		return ExecutionResult{Outcome: provideroperations.OutcomeConfirmed}
	default:
		return ExecutionResult{Outcome: provideroperations.OutcomeTerminalFailure, Reason: "unsupported_effect"}
	}
	if e.publications == nil {
		return ExecutionResult{Outcome: provideroperations.OutcomeRetryableFailure, Reason: "executor_unavailable"}
	}
	provider, closer, chalk, result := e.bound(ctx, input)
	if result != nil {
		return *result
	}
	if chalk != nil && input.Effect == provideroperations.EffectEndEpisode {
		ended := mediaplane.EndEpisodeInput{Provider: provider, TenantID: input.TenantID.String(), EpisodeRef: input.EpisodeID.String()}
		if _, err := chalk.EndEpisodeSessions(ctx, ended); err != nil {
			return providerExecutionFailure(err)
		}
		if e.retired != nil {
			if err := e.retired(ctx, input.TenantID, input.EpisodeID); err != nil {
				return providerExecutionFailure(err)
			}
		}
	}
	if chalk != nil && input.Effect != provideroperations.EffectEndEpisode && input.ControlRevision > 0 {
		revoked := e.revokeSources(ctx, chalk, input)
		if input.Effect != provideroperations.EffectRemoveParticipant || !delivered(revoked) {
			return revoked
		}
		return closeRemovedParticipant(ctx, chalk, input, revoked)
	}

	snapshot, err := e.publications.Latest(ctx, input.TenantID, input.EpisodeID)
	if err != nil {
		return ExecutionResult{Outcome: provideroperations.OutcomeRetryableFailure, Reason: "observation_unavailable"}
	}
	targets, result := operationTargets(snapshot.Publications, input)
	if result != nil {
		return *result
	}
	if len(targets) == 0 {
		return ExecutionResult{Outcome: provideroperations.OutcomeSatisfied}
	}
	if closer == nil {
		return ExecutionResult{Outcome: provideroperations.OutcomeRetryableFailure, Reason: "executor_unavailable"}
	}

	connections := make(map[string][]publicationTarget)
	for _, target := range targets {
		connections[target.reference.ConnectionID] = append(connections[target.reference.ConnectionID], target)
	}
	connectionIDs := make([]string, 0, len(connections))
	for connectionID := range connections {
		connectionIDs = append(connectionIDs, connectionID)
	}
	sort.Strings(connectionIDs)
	budget := e.closeBudget
	if budget == 0 {
		budget = providerCloseBudget
	}
	closeCtx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()

	type closeResult struct {
		closed mediaplane.CloseTracksResponse
		err    error
	}
	closeResults := make([]closeResult, len(connectionIDs))
	semaphore := make(chan struct{}, providerCloseFanOut)
	var closeWaitGroup sync.WaitGroup
	for index, connectionID := range connectionIDs {
		connectionTargets := connections[connectionID]
		tracks := make([]mediaplane.CloseTrack, 0, len(connectionTargets))
		for _, target := range connectionTargets {
			tracks = append(tracks, mediaplane.CloseTrack{Mid: target.reference.MID, Source: target.publication.Source, PublicationID: target.publication.PublicationID})
		}
		closeWaitGroup.Add(1)
		go func(index int, connectionID string, connectionTargets []publicationTarget, tracks []mediaplane.CloseTrack) {
			defer closeWaitGroup.Done()
			select {
			case semaphore <- struct{}{}:
				defer func() { <-semaphore }()
			case <-closeCtx.Done():
				closeResults[index].err = closeCtx.Err()
				return
			}
			if err := closeCtx.Err(); err != nil {
				closeResults[index].err = err
				return
			}
			closed, err := closer.CloseTracks(closeCtx, mediaplane.CloseTracksRequest{
				Provider: provider, ConnectionID: connectionID, Tracks: tracks, Force: true,
				Scope: mediaplane.Scope{
					TenantID: input.TenantID.String(), EpisodeID: input.EpisodeID.String(),
					ParticipantID: connectionTargets[0].publication.ParticipantID.String(), Generation: connectionTargets[0].reference.ParticipantGeneration,
				},
			})
			if errors.Is(err, mediaplane.ErrConnectionNotFound) {
				closed.AlreadyClosed = true
				err = nil
			}
			closeResults[index] = closeResult{closed: closed, err: err}
		}(index, connectionID, connectionTargets, tracks)
	}
	closeWaitGroup.Wait()

	allAlreadyClosed := true
	var closeFailures []error
	recordFailed := false
	for index, connectionID := range connectionIDs {
		closeResult := closeResults[index]
		if closeResult.err != nil {
			allAlreadyClosed = false
			closeFailures = append(closeFailures, closeResult.err)
			continue
		}
		allAlreadyClosed = allAlreadyClosed && closeResult.closed.AlreadyClosed
		connectionTargets := connections[connectionID]
		for _, target := range connectionTargets {
			if err := e.publications.RecordClosedPublication(ctx, mediapublications.CloseInput{
				TenantID: input.TenantID, EpisodeID: input.EpisodeID, ParticipantID: target.publication.ParticipantID,
				ParticipantGeneration: target.reference.ParticipantGeneration, ConnectionID: connectionID,
				MID: target.reference.MID, Source: target.publication.Source, PublicationID: target.publication.PublicationID,
			}); err != nil {
				slog.WarnContext(ctx, "Provider media cleanup observation failed", "operation_id", input.OperationID, "effect", input.Effect, "stage", "record_closed_publication", "error_code", "observation_update_failed")
				recordFailed = true
			}
		}
	}
	if recordFailed {
		return ExecutionResult{Outcome: provideroperations.OutcomeAmbiguous, Reason: "observation_update_failed"}
	}
	budgetExpired := closeCtx.Err() == context.DeadlineExceeded && ctx.Err() == nil
	var firstNonBudgetFailure error
	budgetFailure := false
	for _, err := range closeFailures {
		if budgetExpired && (errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled)) {
			budgetFailure = true
			continue
		}
		if firstNonBudgetFailure == nil {
			firstNonBudgetFailure = err
		}
	}
	if firstNonBudgetFailure != nil {
		result := providerExecutionFailure(firstNonBudgetFailure)
		slog.WarnContext(ctx, "Provider media cleanup failed", "operation_id", input.OperationID, "effect", input.Effect, "stage", "close_tracks", "error_code", result.Reason)
		return result
	}
	if budgetFailure {
		slog.WarnContext(ctx, "Provider media cleanup failed", "operation_id", input.OperationID, "effect", input.Effect, "stage", "close_tracks", "error_code", "timeout")
		return ExecutionResult{Outcome: provideroperations.OutcomeRetryableFailure, Reason: "timeout"}
	}
	if allAlreadyClosed {
		return ExecutionResult{Outcome: provideroperations.OutcomeSatisfied}
	}
	return ExecutionResult{Outcome: provideroperations.OutcomeConfirmed}
}

// revokeSources fences the sources on the Chalk SFU, which stops forwarding and closes
// the publications admitted before the revoke. A track a newer grant admitted stays
// open, so the executor records as closed only the tracks the node reports and never
// follows the revoke with a close of its own. A record a lost response leaves open is
// settled by remote track reconciliation.
func (e *SFUExecutor) revokeSources(ctx context.Context, chalk ChalkNode, input provideroperations.OperationInput) ExecutionResult {
	applied, closed, result := controlSources(ctx, chalk, input, mediaplane.SourceRevoke)
	if result != nil {
		return *result
	}
	if len(applied) == 0 {
		// A newer grant superseded this revoke. Its publication is not ours to close.
		return ExecutionResult{Outcome: provideroperations.OutcomeSatisfied}
	}
	if len(closed) == 0 {
		return ExecutionResult{Outcome: provideroperations.OutcomeConfirmed}
	}
	snapshot, err := e.publications.Latest(ctx, input.TenantID, input.EpisodeID)
	if err != nil {
		return ExecutionResult{Outcome: provideroperations.OutcomeRetryableFailure, Reason: "observation_unavailable"}
	}
	targets, failed := operationTargets(snapshot.Publications, input)
	if failed != nil {
		return *failed
	}
	for _, target := range targets {
		if !closed[mediaplane.ClosedSourceTrack{ConnectionID: target.reference.ConnectionID, MID: target.reference.MID}] {
			continue
		}
		if err := e.publications.RecordClosedPublication(ctx, mediapublications.CloseInput{
			TenantID: input.TenantID, EpisodeID: input.EpisodeID, ParticipantID: target.publication.ParticipantID,
			ParticipantGeneration: target.reference.ParticipantGeneration, ConnectionID: target.reference.ConnectionID,
			MID: target.reference.MID, Source: target.publication.Source, PublicationID: target.publication.PublicationID,
		}); err != nil {
			slog.WarnContext(ctx, "Provider media cleanup observation failed", "operation_id", input.OperationID, "effect", input.Effect, "stage", "record_closed_publication", "error_code", "observation_update_failed")
			return ExecutionResult{Outcome: provideroperations.OutcomeAmbiguous, Reason: "observation_update_failed"}
		}
	}
	return ExecutionResult{Outcome: provideroperations.OutcomeConfirmed}
}

func delivered(result ExecutionResult) bool {
	return result.Outcome == provideroperations.OutcomeConfirmed || result.Outcome == provideroperations.OutcomeSatisfied
}

// closeRemovedParticipant ends the removed Participant's session, so a client that ignores the
// removal stops receiving too. It runs after the revoke, which reports the tracks it closed, and the
// removal is confirmed only once both are done. A node that predates the route confirms on the
// revoke alone, because a retry could not close the session there either.
func closeRemovedParticipant(ctx context.Context, chalk ChalkNode, input provideroperations.OperationInput, revoked ExecutionResult) ExecutionResult {
	err := chalk.CloseParticipant(ctx, mediaplane.Scope{
		TenantID: input.TenantID.String(), EpisodeID: input.EpisodeID.String(),
		ParticipantID: input.ParticipantID.String(), Generation: input.ParticipantGeneration,
	})
	if errors.Is(err, mediaplane.ErrUnsupportedOperation) {
		slog.WarnContext(ctx, "SFU node cannot close a removed participant's session", "operation_id", input.OperationID, "effect", input.Effect, "stage", "close_participant", "error_code", "unsupported_effect")
		return revoked
	}
	if err != nil {
		result := providerExecutionFailure(err)
		slog.WarnContext(ctx, "Provider media cleanup failed", "operation_id", input.OperationID, "effect", input.Effect, "stage", "close_participant", "error_code", result.Reason)
		return result
	}
	return revoked
}

// bound resolves the Episode's Chalk SFU node. Historical providers are not executed.
func (e SFUExecutor) bound(ctx context.Context, input provideroperations.OperationInput) (mediaplane.Provider, TrackCloser, ChalkNode, *ExecutionResult) {
	if e.episodes == nil {
		return mediaplane.ProviderChalkSFU, e.tracks, nil, nil
	}
	name, node, generation, err := e.episodes.BindingOf(ctx, input.TenantID, input.EpisodeID)
	if err != nil {
		result := ExecutionResult{Outcome: provideroperations.OutcomeRetryableFailure, Reason: "observation_unavailable"}
		return "", nil, nil, &result
	}
	if name == "" {
		return "", nil, nil, nil
	}
	if name != mediaplane.ProviderChalkSFU.SettingName() {
		result := ExecutionResult{Outcome: provideroperations.OutcomeTerminalFailure, Reason: "unsupported_provider"}
		return "", nil, nil, &result
	}
	unavailable := ExecutionResult{Outcome: provideroperations.OutcomeRetryableFailure, Reason: "executor_unavailable"}
	if e.chalk == nil {
		return "", nil, nil, &unavailable
	}
	chalk, err := e.chalk(node, generation)
	if err != nil {
		return "", nil, nil, &unavailable
	}
	return mediaplane.ProviderChalkSFU, chalk, chalk, nil
}

// resumePublication grants the source on the bound Chalk SFU node.
func (e SFUExecutor) resumePublication(ctx context.Context, input provideroperations.OperationInput) ExecutionResult {
	if e.episodes == nil {
		return ExecutionResult{Outcome: provideroperations.OutcomeConfirmed}
	}
	_, _, chalk, result := e.bound(ctx, input)
	if result != nil {
		return *result
	}
	if chalk == nil {
		return ExecutionResult{Outcome: provideroperations.OutcomeConfirmed}
	}
	if input.ControlRevision <= 0 {
		return ExecutionResult{Outcome: provideroperations.OutcomeTerminalFailure, Reason: "control_revision_required"}
	}
	applied, _, result := controlSources(ctx, chalk, input, mediaplane.SourceGrant)
	if result != nil {
		return *result
	}
	if len(applied) == 0 {
		// A newer revoke holds the source. Reporting the grant as done would show
		// a publication the node will never forward.
		return ExecutionResult{Outcome: provideroperations.OutcomeTerminalFailure, Reason: "source_revoked"}
	}
	return ExecutionResult{Outcome: provideroperations.OutcomeConfirmed}
}

// controlSources sends one action for every source the operation names at its
// control revision, and returns the sources the node applied it to.
func controlSources(ctx context.Context, chalk ChalkNode, input provideroperations.OperationInput, action mediaplane.SourceAction) (map[mediaplane.PublicationSource]bool, map[mediaplane.ClosedSourceTrack]bool, *ExecutionResult) {
	sources := []mediaplane.PublicationSource{input.PublicationSource}
	if input.Effect == provideroperations.EffectRemoveParticipant {
		sources = mediaplane.SelectableSources
	}
	controls := make([]mediaplane.SourceControl, 0, len(sources)+1)
	for _, source := range sources {
		controls = append(controls, mediaplane.SourceControl{ParticipantID: input.ParticipantID.String(), Source: source, Action: action, Revision: input.ControlRevision})
		// Tab audio is published with the screen and follows its control.
		if companion, ok := source.Companion(); ok {
			controls = append(controls, mediaplane.SourceControl{ParticipantID: input.ParticipantID.String(), Source: companion, Action: action, Revision: input.ControlRevision})
		}
	}
	results, err := chalk.ControlSources(ctx, mediaplane.ControlSourcesInput{TenantID: input.TenantID.String(), EpisodeID: input.EpisodeID.String(), Controls: controls})
	if err != nil {
		result := providerExecutionFailure(err)
		slog.WarnContext(ctx, "Provider source control failed", "operation_id", input.OperationID, "effect", input.Effect, "action", action, "error_code", result.Reason)
		return nil, nil, &result
	}
	applied, closed := map[mediaplane.PublicationSource]bool{}, map[mediaplane.ClosedSourceTrack]bool{}
	for _, result := range results {
		if result.Applied {
			applied[result.Source] = true
		}
		for _, track := range result.Closed {
			closed[track] = true
		}
	}
	return applied, closed, nil
}

type publicationTarget struct {
	publication provideroperations.Publication
	reference   mediapublications.Reference
}

func operationTargets(publications []provideroperations.Publication, input provideroperations.OperationInput) ([]publicationTarget, *ExecutionResult) {
	targets := make([]publicationTarget, 0, len(publications))
	for _, publication := range publications {
		if publication.PublicationID == "" || !publicationMatchesOperation(publication, input) {
			continue
		}
		reference, err := mediapublications.ParseReference(publication.PublicationID)
		if err != nil {
			result := ExecutionResult{Outcome: provideroperations.OutcomeTerminalFailure, Reason: "invalid_publication_reference"}
			return nil, &result
		}
		if !reference.HasMID || !reference.HasParticipantGeneration {
			result := ExecutionResult{Outcome: provideroperations.OutcomeTerminalFailure, Reason: "legacy_publication_reference"}
			return nil, &result
		}
		if input.Effect != provideroperations.EffectEndEpisode && reference.ParticipantGeneration != input.ParticipantGeneration {
			continue
		}
		targets = append(targets, publicationTarget{publication: publication, reference: reference})
	}
	return targets, nil
}

func publicationMatchesOperation(publication provideroperations.Publication, input provideroperations.OperationInput) bool {
	switch input.Effect {
	case provideroperations.EffectRevokePublication:
		return publication.ParticipantID == input.ParticipantID && (publication.Source == input.PublicationSource || publication.Source.IsCompanionOf(input.PublicationSource))
	case provideroperations.EffectRemoveParticipant:
		return publication.ParticipantID == input.ParticipantID
	case provideroperations.EffectEndEpisode:
		return true
	default:
		return false
	}
}

func providerExecutionFailure(err error) ExecutionResult {
	switch {
	case errors.Is(err, mediaplane.ErrUnsupportedOperation):
		return ExecutionResult{Outcome: provideroperations.OutcomeTerminalFailure, Reason: "unsupported_effect"}
	case errors.Is(err, mediaplane.ErrProviderFailed):
		reason := "provider_result_ambiguous"
		var failure interface{ ProviderFailureCode() string }
		if errors.As(err, &failure) {
			reason = "provider_" + failure.ProviderFailureCode()
		}
		return ExecutionResult{Outcome: provideroperations.OutcomeAmbiguous, Reason: reason}
	case errors.Is(err, mediaplane.ErrProviderUnauthorized):
		return ExecutionResult{Outcome: provideroperations.OutcomeRetryableFailure, Reason: "provider_unauthorized"}
	case errors.Is(err, mediaplane.ErrProviderRateLimited):
		return ExecutionResult{Outcome: provideroperations.OutcomeRetryableFailure, Reason: "provider_rate_limited"}
	default:
		return ExecutionResult{Outcome: provideroperations.OutcomeRetryableFailure, Reason: "provider_unavailable"}
	}
}

func recordingExecutionFailure(err error) ExecutionResult {
	switch {
	case errors.Is(err, tenantlimits.ErrRecordingLimitReached):
		return ExecutionResult{Outcome: provideroperations.OutcomeTerminalFailure, Reason: tenantlimits.RecordingLimitReason}
	case errors.Is(err, provideroperations.ErrInvalidRecordingReservation),
		errors.Is(err, provideroperations.ErrInvalidOperationID):
		return ExecutionResult{Outcome: provideroperations.OutcomeTerminalFailure, Reason: "recording_invalid_envelope"}
	case errors.Is(err, recordingpipeline.ErrRecordingCapacityUnavailable),
		errors.Is(err, recordingpipeline.ErrCapacityExceeded):
		return ExecutionResult{Outcome: provideroperations.OutcomeTerminalFailure, Reason: "recording_capacity_unavailable"}
	case errors.Is(err, recordingpipeline.ErrCaptureUnsupported):
		return ExecutionResult{Outcome: provideroperations.OutcomeTerminalFailure, Reason: "recording_capture_unsupported"}
	case errors.Is(err, recordingpipeline.ErrReservationConflict),
		errors.Is(err, recordingpipeline.ErrStopConflict),
		errors.Is(err, recordingpipeline.ErrInvalidStateTransition),
		errors.Is(err, recordingpipeline.ErrPipelineNotFound),
		errors.Is(err, recordingpipeline.ErrInvalidRecordingID):
		return ExecutionResult{Outcome: provideroperations.OutcomeTerminalFailure, Reason: "recording_terminal_state"}
	default:
		return ExecutionResult{Outcome: provideroperations.OutcomeRetryableFailure, Reason: "recording_unavailable"}
	}
}
