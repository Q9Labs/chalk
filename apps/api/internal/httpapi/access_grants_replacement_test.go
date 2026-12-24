package httpapi

import (
	"context"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/spaces"
	"github.com/q9labs/chalk/apps/api/internal/tenants"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// unusedSessionPlane holds a session no browser has used, and hands it out again when a create allows that.
type unusedSessionPlane struct {
	goneSessionPlane
}

func (p *unusedSessionPlane) ResolveEpisode(context.Context, tenants.Tenant, spaces.Space, utilities.ID) (*mediaplane.Service, error) {
	service := mediaplane.NewServiceForProvider(mediaplane.ProviderChalkSFU, p)
	return &service, nil
}

func (p *unusedSessionPlane) CreateJoin(ctx context.Context, input mediaplane.CreateJoinInput) (mediaplane.Join, error) {
	if input.ReuseUnused {
		return mediaplane.Join{Provider: mediaplane.ProviderChalkSFU, ClientPayload: map[string]any{"connectionId": "sfu-unused"}}, nil
	}
	return p.goneSessionPlane.CreateJoin(ctx, input)
}

// A host asks for a replacement without the media token, and the client refuses one that comes back unchanged.
func TestAccessGrantReplacementWithoutAMediaTokenIsAnotherConnection(t *testing.T) {
	id, err := utilities.ParseID("11111111-1111-4111-8111-111111111111")
	if err != nil {
		t.Fatal(err)
	}
	plane := &unusedSessionPlane{}
	join, err := createAccessGrantJoin(t.Context(), plane, plane, plane, issueAccessGrantRequest{
		TenantID: id, SpaceID: id, EpisodeID: id, ParticipantID: id,
		MediaClients: mediaplane.AllClientProviders(),
		Body:         issueAccessGrantBody{ParticipantGeneration: 1, ReplaceMediaConnection: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	if got := join.ClientPayload["connectionId"]; got != "sfu-new-1" {
		t.Fatalf("replacement returned %v, want a new connection", got)
	}
}
