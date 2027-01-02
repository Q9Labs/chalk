package publicinviteapp

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/accessgrants"
	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/publicinvites"
	"github.com/q9labs/chalk/apps/api/internal/spaces"
	"github.com/q9labs/chalk/apps/api/internal/synctokens"
	"github.com/q9labs/chalk/apps/api/internal/tenants"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

var (
	ErrAccessUnavailable = publicinvites.ErrAccessUnavailable
	ErrInvalidAccess     = errors.New("invalid public access adapter configuration")
)

// releaseRefusedSeatTimeout bounds how long a refused person waits for their seat to be given back.
const releaseRefusedSeatTimeout = 5 * time.Second

type PublicJoinService interface {
	JoinPublic(context.Context, episodes.PublicJoinInput) (episodes.PublicJoinResult, error)
	FindPublic(context.Context, episodes.PublicAccessInput) (episodes.PublicJoinResult, error)
	LeavePublic(context.Context, episodes.PublicLeaveInput) (episodes.PublicLeaveResult, error)
	WaitPublicParticipantReady(context.Context, episodes.PublicParticipantKey) (episodes.PublicJoinResult, error)
}

type SpaceLookup interface {
	GetSpace(context.Context, utilities.ID, utilities.ID) (spaces.Space, error)
}

type TenantLookup interface {
	GetTenant(context.Context, utilities.ID) (tenants.Tenant, error)
}

type MediaResolver interface {
	ResolveEpisode(context.Context, tenants.Tenant, spaces.Space, utilities.ID) (*mediaplane.Service, error)
}

type SyncIssuer interface {
	IssueForParticipant(ctx context.Context, key synctokens.SubjectKey, backend bool) (synctokens.Token, error)
}

type MediaProofVerifier interface {
	Verify(context.Context, string) (accessgrants.Subject, error)
}

type MediaProofRecoveryVerifier interface {
	VerifyForRecovery(context.Context, string) (accessgrants.Subject, error)
}

type AccessConfig struct {
	Episodes           PublicJoinService
	Spaces             SpaceLookup
	Tenants            TenantLookup
	MediaResolver      MediaResolver
	SyncTokens         SyncIssuer
	MediaTokens        MediaIssuer
	MediaProof         MediaProofVerifier
	MediaProofRecovery MediaProofRecoveryVerifier
	// ManagedTenantID owns the anonymous public Spaces. Its guests have no
	// accountable owner, so they never receive relay (TURN) credentials.
	ManagedTenantID utilities.ID

	ReadyTimeout time.Duration
	PollInterval time.Duration
}

type accessPort struct {
	episodes           PublicJoinService
	spaces             SpaceLookup
	tenants            TenantLookup
	mediaResolver      MediaResolver
	syncTokens         SyncIssuer
	mediaTokens        MediaIssuer
	mediaProof         MediaProofVerifier
	mediaProofRecovery MediaProofRecoveryVerifier
	managedTenantID    utilities.ID

	readyTimeout time.Duration
	pollInterval time.Duration
}

func NewAccessPort(config AccessConfig) (publicinvites.Access, error) {
	if config.Episodes == nil || config.Spaces == nil || config.Tenants == nil || config.MediaResolver == nil || config.SyncTokens == nil || config.MediaTokens == nil {
		return nil, ErrInvalidAccess
	}
	if config.ManagedTenantID.IsZero() {
		return nil, ErrInvalidAccess
	}
	if config.MediaProofRecovery == nil {
		if recovery, ok := config.MediaProof.(MediaProofRecoveryVerifier); ok {
			config.MediaProofRecovery = recovery
		}
	}
	if config.ReadyTimeout <= 0 {
		config.ReadyTimeout = 2 * time.Second
	}
	if config.PollInterval <= 0 {
		config.PollInterval = 20 * time.Millisecond
	}
	if config.PollInterval >= config.ReadyTimeout {
		return nil, ErrInvalidAccess
	}
	return accessPort{
		episodes: config.Episodes, spaces: config.Spaces, tenants: config.Tenants, mediaResolver: config.MediaResolver,
		syncTokens: config.SyncTokens, mediaTokens: config.MediaTokens, mediaProof: config.MediaProof,
		mediaProofRecovery: config.MediaProofRecovery, managedTenantID: config.ManagedTenantID,
		readyTimeout: config.ReadyTimeout, pollInterval: config.PollInterval,
	}, nil
}

func (a accessPort) GrantPublicAccess(ctx context.Context, input publicinvites.PublicAccessInput) (publicinvites.PublicAccessGrant, error) {
	arrival := input.Arrival
	// An authenticated arrival can collect its approved grant before it has a
	// media proof. Reuse the admitted Participant and provider connection.
	if arrival.State == publicinvites.ArrivalAdmitted {
		return a.resumePublicAccess(ctx, arrival, input.MediaClients, false)
	}
	var result episodes.PublicJoinResult
	var err error
	if input.Admission != nil {
		result, err = a.episodes.FindPublic(ctx, episodes.PublicAccessInput{
			TenantID: arrival.TenantID, SpaceID: arrival.SpaceID, AccountID: arrival.AccountID,
			IdentityMode: string(arrival.IdentityMode), EpisodeID: input.Admission.EpisodeID,
			ParticipantID: input.Admission.ParticipantID, ParticipantGeneration: input.Admission.ParticipantGeneration,
		})
		if errors.Is(err, episodes.ErrEpisodeNotActive) || errors.Is(err, episodes.ErrEpisodeNotFound) || errors.Is(err, episodes.ErrParticipantNotActive) {
			return publicinvites.PublicAccessGrant{}, publicinvites.ErrArrivalUnavailable
		}
	} else {
		pendingArrivalID := utilities.ID{}
		if input.RequireAdmission != "" {
			pendingArrivalID = arrival.ArrivalHandle
		}
		role := input.Role
		if role == "" {
			role = publicinvites.PublicRoleCollaborator
		}
		result, err = a.episodes.JoinPublic(ctx, episodes.PublicJoinInput{
			PendingArrivalID: pendingArrivalID,
			AdmissionMode:    string(input.RequireAdmission),
			TenantID:         arrival.TenantID, SpaceID: arrival.SpaceID, AccountID: arrival.AccountID,
			IdentityMode: string(arrival.IdentityMode), DisplayName: arrival.DisplayName,
			Role:    role,
			Request: episodes.Request{Key: arrival.IdempotencyKey, Fingerprint: arrival.IdempotencyFingerprint},

			MediaClients: input.MediaClients,
		})
		if errors.Is(err, episodes.ErrParticipantNotActive) {
			// A repeated request whose seat was given back, such as one the full call refused, needs a new arrival.
			return publicinvites.PublicAccessGrant{}, publicinvites.ErrArrivalUnavailable
		}
	}
	if err != nil {
		return publicinvites.PublicAccessGrant{}, err
	}
	ready, err := a.waitReady(ctx, result)
	if err != nil {
		return publicinvites.PublicAccessGrant{}, err
	}
	grant, err := a.issue(ctx, arrival, ready, input.MediaClients, false, false)
	// The seat is this arrival's when a host approved it or this request made it. A member's other tab may hold theirs.
	ownsSeat := input.Admission != nil || result.Intent.RequestKey == arrival.IdempotencyKey
	if errors.Is(err, mediaplane.ErrEpisodeFull) && ownsSeat {
		return publicinvites.PublicAccessGrant{}, errors.Join(err, a.releaseRefusedSeat(ctx, arrival, ready.Participant))
	}
	return grant, err
}

// releaseRefusedSeat gives back the seat of a person the full call refused, so nobody in the call sees them as joined.
// It outlives the request: a visitor who closed the page must not keep the seat.
func (a accessPort) releaseRefusedSeat(ctx context.Context, arrival publicinvites.Arrival, participant episodes.Participant) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), releaseRefusedSeatTimeout)
	defer cancel()
	_, err := a.episodes.LeavePublic(ctx, episodes.PublicLeaveInput{
		TenantID: participant.TenantID, SpaceID: participant.SpaceID, EpisodeID: participant.EpisodeID,
		ParticipantID: participant.ID, ParticipantGeneration: participant.Generation,
		Request: episodes.Request{Key: "public-full-" + arrival.ArrivalHandle.String(), Fingerprint: arrival.IdempotencyFingerprint},
	})
	if err != nil {
		return fmt.Errorf("release the seat of a person the full call refused: %w", err)
	}
	return nil
}

func (a accessPort) RefreshPublicAccess(ctx context.Context, input publicinvites.PublicAccessInput) (publicinvites.PublicAccessGrant, error) {
	arrival := input.Arrival
	if arrival.Provider == "" || arrival.ProviderSubject == "" {
		return publicinvites.PublicAccessGrant{}, ErrAccessUnavailable
	}
	if strings.TrimSpace(input.MediaProof) == "" {
		return publicinvites.PublicAccessGrant{}, publicinvites.ErrMediaProofRejected
	}
	if input.ReplaceMediaConnection {
		if arrival.State != publicinvites.ArrivalAdmitted {
			return publicinvites.PublicAccessGrant{}, publicinvites.ErrMediaProofRejected
		}
		if a.mediaProofRecovery == nil {
			return publicinvites.PublicAccessGrant{}, ErrAccessUnavailable
		}
		proof, err := a.mediaProofRecovery.VerifyForRecovery(ctx, input.MediaProof)
		if err != nil {
			if errors.Is(err, accessgrants.ErrExpired) {
				return publicinvites.PublicAccessGrant{}, fmt.Errorf("%w: %v", publicinvites.ErrMediaProofExpired, err)
			}
			return publicinvites.PublicAccessGrant{}, fmt.Errorf("%w: %v", publicinvites.ErrMediaProofRejected, err)
		}
		if !sameMediaSubject(proof, arrival) {
			return publicinvites.PublicAccessGrant{}, publicinvites.ErrMediaProofRejected
		}
	} else {
		if a.mediaProof == nil {
			return publicinvites.PublicAccessGrant{}, ErrAccessUnavailable
		}
		proof, err := a.mediaProof.Verify(ctx, input.MediaProof)
		if err != nil {
			if errors.Is(err, accessgrants.ErrExpired) {
				return publicinvites.PublicAccessGrant{}, fmt.Errorf("%w: %v", publicinvites.ErrMediaProofExpired, err)
			}
			return publicinvites.PublicAccessGrant{}, fmt.Errorf("%w: %v", publicinvites.ErrMediaProofRejected, err)
		}
		if !sameMediaSubject(proof, arrival) {
			return publicinvites.PublicAccessGrant{}, publicinvites.ErrMediaProofRejected
		}
		ctx = mediaplane.WithHandOut(ctx, proof.CredentialID)
	}
	return a.resumePublicAccess(ctx, arrival, input.MediaClients, input.ReplaceMediaConnection)
}

func (a accessPort) resumePublicAccess(ctx context.Context, arrival publicinvites.Arrival, clients mediaplane.ClientProviders, replaceMediaConnection bool) (publicinvites.PublicAccessGrant, error) {
	if arrival.Provider == "" || arrival.ProviderSubject == "" {
		return publicinvites.PublicAccessGrant{}, ErrAccessUnavailable
	}
	result, err := a.episodes.FindPublic(ctx, episodes.PublicAccessInput{
		TenantID: arrival.TenantID, SpaceID: arrival.SpaceID, EpisodeID: arrival.EpisodeID,
		ParticipantID: arrival.ParticipantID, ParticipantGeneration: arrival.ParticipantGeneration,
		AccountID: arrival.AccountID, IdentityMode: string(arrival.IdentityMode),
	})
	if errors.Is(err, episodes.ErrParticipantNotActive) {
		// A refresh that overlaps Leave finds the participant already leaving. The arrival is about to be Left, so
		// answer as the arrival will a moment later instead of a 500.
		return publicinvites.PublicAccessGrant{}, publicinvites.ErrArrivalUnavailable
	}
	if err != nil {
		return publicinvites.PublicAccessGrant{}, err
	}
	ready, err := a.waitReady(ctx, result)
	if err != nil {
		return publicinvites.PublicAccessGrant{}, err
	}
	if result.Participant.TenantID != arrival.TenantID || result.Participant.SpaceID != arrival.SpaceID || result.Participant.EpisodeID != arrival.EpisodeID || result.Participant.ID != arrival.ParticipantID || result.Participant.Generation != arrival.ParticipantGeneration {
		return publicinvites.PublicAccessGrant{}, publicinvites.ErrMediaProofRejected
	}
	return a.issue(ctx, arrival, ready, clients, true, replaceMediaConnection)
}

func (a accessPort) RevokePublicAccess(ctx context.Context, input publicinvites.PublicAccessInput) error {
	arrival := input.Arrival
	if arrival.EpisodeID.IsZero() || arrival.ParticipantID.IsZero() || arrival.ParticipantGeneration <= 0 {
		return ErrAccessUnavailable
	}
	_, err := a.episodes.LeavePublic(ctx, episodes.PublicLeaveInput{
		TenantID: arrival.TenantID, SpaceID: arrival.SpaceID, EpisodeID: arrival.EpisodeID,
		ParticipantID: arrival.ParticipantID, ParticipantGeneration: arrival.ParticipantGeneration,
		Request: episodes.Request{Key: "public-leave-" + arrival.ArrivalHandle.String(), Fingerprint: arrival.IdempotencyFingerprint},
	})
	if err != nil {
		return err
	}

	// The lifecycle request is durable. Provider removal is deliberately best
	// effort so a provider outage cannot undo that request or keep the arrival
	// in its admitted state.
	service, episode, err := a.resolveMedia(ctx, arrival.TenantID, arrival.SpaceID, arrival.EpisodeID, arrival.Provider)
	if err != nil {
		return nil
	}
	_ = service.RemoveParticipant(ctx, mediaplane.RemoveParticipantInput{
		Provider: service.Provider(), Scope: scopeOf(arrival.TenantID, arrival.EpisodeID, arrival.ParticipantID, arrival.ParticipantGeneration),
		EpisodeRef: episode.Ref, ParticipantRef: arrival.ProviderSubject,
	})
	return nil
}

func (a accessPort) DiscardPublicAccess(ctx context.Context, grant publicinvites.PublicAccessGrant) error {
	service, episode, err := a.resolveMedia(ctx, grant.TenantID, grant.SpaceID, grant.EpisodeID, grant.Provider)
	if err != nil {
		return err
	}
	return service.RemoveParticipant(ctx, mediaplane.RemoveParticipantInput{
		Provider: service.Provider(), Scope: scopeOf(grant.TenantID, grant.EpisodeID, grant.ParticipantID, grant.ParticipantGeneration),
		EpisodeRef: episode.Ref, ParticipantRef: grant.ProviderSubject,
	})
}

func (a accessPort) waitReady(ctx context.Context, result episodes.PublicJoinResult) (episodes.PublicJoinResult, error) {
	readyContext, cancel := context.WithTimeout(ctx, a.readyTimeout)
	defer cancel()
	key := episodes.PublicParticipantKey{
		TenantID: result.Participant.TenantID, SpaceID: result.Participant.SpaceID,
		EpisodeID: result.Participant.EpisodeID, ParticipantID: result.Participant.ID,
		ParticipantGeneration: result.Participant.Generation,
	}
	for {
		ready, err := a.episodes.WaitPublicParticipantReady(readyContext, key)
		if err == nil {
			return ready, nil
		}
		if !errors.Is(err, episodes.ErrPublicParticipantNotReady) {
			return episodes.PublicJoinResult{}, err
		}
		timer := time.NewTimer(a.pollInterval)
		select {
		case <-readyContext.Done():
			if errors.Is(readyContext.Err(), context.DeadlineExceeded) {
				return episodes.PublicJoinResult{}, fmt.Errorf("%w: participant readiness timed out", ErrAccessUnavailable)
			}
			return episodes.PublicJoinResult{}, readyContext.Err()
		case <-timer.C:
		}
	}
}

func (a accessPort) issue(ctx context.Context, arrival publicinvites.Arrival, result episodes.PublicJoinResult, clients mediaplane.ClientProviders, refresh, replaceMediaConnection bool) (publicinvites.PublicAccessGrant, error) {
	service, episode, err := a.resolveMedia(ctx, arrival.TenantID, arrival.SpaceID, result.Episode.ID, arrival.Provider)
	if err != nil {
		return publicinvites.PublicAccessGrant{}, err
	}
	// The Episode keeps its provider. A guest whose SDK cannot run it is refused
	// here, before any provider work, and needs a newer app.
	if !clients.Runs(service.Provider()) {
		return publicinvites.PublicAccessGrant{}, mediaplane.ErrClientUnsupported
	}
	// Guests of an account's Space inherit that account's relay allowance;
	// anonymous public Spaces have no accountable owner.
	allowRelay := arrival.TenantID != a.managedTenantID
	var join mediaplane.Join
	if refresh && !replaceMediaConnection {
		join, err = service.ResumeJoin(ctx, mediaplane.ResumeJoinInput{
			Provider: service.Provider(), Scope: scopeOf(result.Participant.TenantID, result.Participant.EpisodeID, result.Participant.ID, result.Participant.Generation), Episode: episode, ExternalParticipantID: result.Participant.ID.String(), ConnectionRef: arrival.ProviderSubject,
			AllowRelay: allowRelay,
		})
	} else {
		join, err = service.CreateJoin(ctx, mediaplane.CreateJoinInput{
			Provider: service.Provider(), Scope: scopeOf(result.Participant.TenantID, result.Participant.EpisodeID, result.Participant.ID, result.Participant.Generation), Episode: episode,
			ParticipantName: arrival.DisplayName, ExternalParticipantID: result.Participant.ID.String(), ParticipantPreset: "contributor",
			Metadata:   map[string]string{"tenant_id": arrival.TenantID.String(), "space_id": arrival.SpaceID.String()},
			AllowRelay: allowRelay, ReuseUnused: !refresh,
		})
	}
	if err != nil {
		return publicinvites.PublicAccessGrant{}, err
	}
	providerSubject, clientPayload, err := publicJoinPayload(join)
	if err != nil {
		return publicinvites.PublicAccessGrant{}, err
	}
	if refresh && !replaceMediaConnection && providerSubject != arrival.ProviderSubject {
		return publicinvites.PublicAccessGrant{}, ErrAccessUnavailable
	}
	syncToken, err := a.syncTokens.IssueForParticipant(ctx, synctokens.SubjectKey{TenantID: arrival.TenantID, SpaceID: arrival.SpaceID, EpisodeID: result.Episode.ID, ParticipantID: result.Participant.ID}, false)
	if err != nil {
		return publicinvites.PublicAccessGrant{}, err
	}
	provider := string(service.Provider())
	mediaSubject := accessgrants.Subject{
		TenantID: arrival.TenantID, SpaceID: arrival.SpaceID, EpisodeID: result.Episode.ID,
		ParticipantID: result.Participant.ID, ParticipantGeneration: result.Participant.Generation,
		Provider: provider, ConnectionID: providerSubject, CredentialID: mediaplane.HandOut(ctx),
	}
	mediaToken, telemetryToken, err := issueGrantCredentials(ctx, a.mediaTokens, clients, mediaSubject)
	if err != nil {
		return publicinvites.PublicAccessGrant{}, err
	}
	expiresAt := syncToken.ExpiresAt
	if !mediaToken.ExpiresAt.IsZero() && mediaToken.ExpiresAt.Before(expiresAt) {
		expiresAt = mediaToken.ExpiresAt
	}

	return publicinvites.PublicAccessGrant{
		SyncToken: syncToken.Value, MediaToken: mediaToken.Token, Telemetry: telemetryToken, ExpiresAt: expiresAt,
		TenantID: arrival.TenantID, SpaceID: arrival.SpaceID, EpisodeID: result.Episode.ID, StartedAt: syncToken.StartedAt,
		ParticipantID: result.Participant.ID, ParticipantGeneration: result.Participant.Generation,
		Provider: provider, ProviderSubject: providerSubject, ClientPayload: clientPayload,
	}, nil
}

func (a accessPort) resolveMedia(ctx context.Context, tenantID, spaceID, episodeID utilities.ID, persistedProvider string) (*mediaplane.Service, mediaplane.Episode, error) {
	tenant, err := a.tenants.GetTenant(ctx, tenantID)
	if err != nil {
		return nil, mediaplane.Episode{}, err
	}
	space, err := a.spaces.GetSpace(ctx, tenantID, spaceID)
	if err != nil {
		return nil, mediaplane.Episode{}, err
	}
	if tenant.ID != tenantID || space.TenantID != tenantID || space.ID != spaceID {
		return nil, mediaplane.Episode{}, ErrAccessUnavailable
	}
	service, err := a.mediaResolver.ResolveEpisode(ctx, tenant, space, episodeID)
	if err != nil || service == nil {
		if err != nil {
			return nil, mediaplane.Episode{}, err
		}
		return nil, mediaplane.Episode{}, ErrAccessUnavailable
	}
	if persistedProvider != "" && string(service.Provider()) != persistedProvider {
		return nil, mediaplane.Episode{}, ErrAccessUnavailable
	}
	if service.Provider() != mediaplane.ProviderChalkSFU {
		return nil, mediaplane.Episode{}, ErrAccessUnavailable
	}
	episode, err := service.EnsureEpisode(ctx, mediaplane.EnsureEpisodeInput{
		Provider: service.Provider(), EpisodeKey: episodeID.String(), Title: "public-" + episodeID.String(),
		Metadata: map[string]string{"tenant_id": tenantID.String(), "space_id": spaceID.String(), "episode_id": episodeID.String()},
	})
	if err != nil {
		return nil, mediaplane.Episode{}, err
	}
	if episode.Provider != service.Provider() || strings.TrimSpace(episode.Ref) == "" {
		return nil, mediaplane.Episode{}, ErrAccessUnavailable
	}
	return service, episode, nil
}

// scopeOf names the Participant connection the Chalk SFU acts on.
func scopeOf(tenantID, episodeID, participantID utilities.ID, generation int64) mediaplane.Scope {
	return mediaplane.Scope{TenantID: tenantID.String(), EpisodeID: episodeID.String(), ParticipantID: participantID.String(), Generation: generation}
}

func publicJoinPayload(join mediaplane.Join) (string, publicinvites.PublicAccessClientPayload, error) {
	connectionID, ok := join.ClientPayload["connectionId"].(string)
	episodeRef, refOK := join.ClientPayload["episodeRef"].(string)
	if !ok || !refOK || strings.TrimSpace(connectionID) == "" || strings.TrimSpace(episodeRef) == "" {
		return "", publicinvites.PublicAccessClientPayload{}, ErrAccessUnavailable
	}
	iceServers, _ := join.ClientPayload["iceServers"].([]mediaplane.ICEServer)
	flags, _ := join.ClientPayload["capabilities"].(map[string]any)
	capabilities := publicinvites.PublicAccessCapabilities{
		ServerLayerAdaptation: flags["serverLayerAdaptation"] == true,
		SubscriptionState:     flags["subscriptionState"] == true,
		ICERestart:            flags["iceRestart"] == true,
		PullPublished:         flags["pullPublished"] == true,
		UnifiedSignaling:      flags["unifiedSignaling"] == true,
		MuteInPlace:           flags["muteInPlace"] == true,
		KeepsIdleSession:      flags["keepsIdleSession"] == true,
	}
	capabilities.DirectSignalingURL, _ = flags["directSignalingUrl"].(string)
	return connectionID, publicinvites.PublicAccessClientPayload{ConnectionID: connectionID, EpisodeRef: episodeRef, ICEServers: iceServers, Capabilities: capabilities}, nil
}

func sameMediaSubject(subject accessgrants.Subject, arrival publicinvites.Arrival) bool {
	if subject.TenantID != arrival.TenantID || subject.SpaceID != arrival.SpaceID || subject.EpisodeID != arrival.EpisodeID || subject.ParticipantID != arrival.ParticipantID || subject.ParticipantGeneration != arrival.ParticipantGeneration || subject.Provider != arrival.Provider {
		return false
	}
	return arrival.Provider == publicinvites.PublicProviderChalkSFU &&
		subject.ConnectionID == arrival.ProviderSubject && subject.ProviderSubject == ""
}

var _ publicinvites.Access = accessPort{}
