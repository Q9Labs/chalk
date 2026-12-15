package httpapi

import (
	"context"
	"errors"

	"github.com/q9labs/chalk/apps/api/internal/authentication"
	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type admitParticipantRequest struct {
	Admission          episodes.AdmissionMode `json:"admission,omitempty"`
	ParticipantID      string                 `json:"participant_id,omitempty"`
	Name               string                 `json:"name"`
	Description        string                 `json:"description,omitempty"`
	Metadata           utilities.OptionalJSON `json:"metadata"`
	Role               string                 `json:"role"`
	IdentityID         string                 `json:"identity_id,omitempty"`
	IdentityExternalID string                 `json:"identity_external_id,omitempty"`
	IdentityKind       episodes.IdentityKind  `json:"identity_kind,omitempty"`
}

type admitParticipantEndpointRequest struct {
	TenantID      utilities.ID
	SpaceID       utilities.ID
	EpisodeID     utilities.ID
	RequestKey    string
	ParticipantID utilities.ID
	IdentityID    utilities.ID
	MediaClients  mediaplane.ClientProviders
	Body          admitParticipantRequest
}

// checkAdmissionPreconditions refuses an agent identity the caller may not register and an SDK
// that cannot run the Episode's media before admission stores the Participant and takes a join
// seat. Other resolution failures surface from the join below, so a waiting-room request needs no media.
func checkAdmissionPreconditions(ctx context.Context, request admitParticipantEndpointRequest, media MediaPlaneResolver, spacesService SpaceService, tenantsService TenantService) error {
	if err := authorizeParticipantDetails(ctx, request.Body.IdentityKind, request.Body.Description); err != nil {
		return err
	}
	// The check creates no session, and a waiting room may never admit the caller, so it leaves the
	// Episode's first-join placement to the call that creates its first session.
	if _, err := resolveMediaPlaneForClients(mediaplane.ForCompatibilityCheck(ctx), media, spacesService, tenantsService, request.TenantID, request.SpaceID, request.EpisodeID, request.MediaClients); errors.Is(err, mediaplane.ErrClientUnsupported) {
		return err
	}
	return nil
}

func authorizeParticipantDetails(ctx context.Context, kind episodes.IdentityKind, description string) error {
	if kind != episodes.IdentityKindAgent && description == "" {
		return nil
	}
	if _, ok := authentication.PrincipalFromContext(ctx); !ok {
		return apiErrorUnauthenticated
	}
	if err := episodes.AuthorizeAgentSeat(kind == episodes.IdentityKindAgent, backendCaller(ctx)); err != nil {
		return err
	}
	if backendCaller(ctx) {
		return nil
	}
	return apiErrorParticipantDescriptionForbidden
}

// backendCaller reports whether a Tenant API key or a service, rather than a person's session, made the request.
func backendCaller(ctx context.Context) bool {
	principal, ok := authentication.PrincipalFromContext(ctx)
	return ok && (principal.Kind == authentication.PrincipalAPIKey || principal.Kind == authentication.PrincipalService)
}
