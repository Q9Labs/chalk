package postgres

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// resolveAdmissionIdentity settles the admitted identity's stored kind, so an existing agent named by id or external
// id is an agent seat whatever kind the request claims, then applies the Agent policy.
func resolveAdmissionIdentity(ctx context.Context, queries *sqlc.Queries, input *episodes.AdmitParticipantInput) error {
	if err := settleAdmissionIdentityKind(ctx, queries, input); err != nil {
		return err
	}
	return episodes.AuthorizeAgentSeat(input.IdentityKind == episodes.IdentityKindAgent, input.Backend)
}

func settleAdmissionIdentityKind(ctx context.Context, queries *sqlc.Queries, input *episodes.AdmitParticipantInput) error {
	if !input.IdentityID.IsZero() {
		kind, err := queries.GetAdmissionIdentityKind(ctx, sqlc.GetAdmissionIdentityKindParams{TenantID: uuid(input.TenantID), ID: uuid(input.IdentityID)})
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("read admission identity kind: %w", err)
		}
		if input.IdentityKind == episodes.IdentityKindAgent && kind != string(episodes.IdentityKindAgent) {
			return episodes.ErrIdentityKindConflict
		}
		input.IdentityKind = episodes.IdentityKind(kind)
		return nil
	}
	if input.IdentityExternalID == "" {
		return nil
	}
	identityID, err := utilities.NewID()
	if err != nil {
		return fmt.Errorf("allocate admission identity: %w", err)
	}
	identity, err := queries.ResolveAdmissionIdentity(ctx, sqlc.ResolveAdmissionIdentityParams{
		ID: uuid(identityID), TenantID: uuid(input.TenantID), Kind: string(input.IdentityKind), ExternalID: input.IdentityExternalID, DisplayName: input.Name,
	})
	if err != nil {
		return fmt.Errorf("resolve admission identity: %w", err)
	}
	if identity.Kind != string(input.IdentityKind) {
		return episodes.ErrIdentityKindConflict
	}
	input.IdentityID = utilities.IDFromBytes(identity.ID.Bytes)
	return nil
}
