package postgres

import (
	"context"
	"errors"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/spaces"
	"github.com/q9labs/chalk/apps/api/internal/tenants"
)

// fullOperatorNode refuses the node an operator named, as a full one does, and keeps the name it was asked for.
type fullOperatorNode struct{ asked *string }

func (b fullOperatorNode) ResolveBinding(_ context.Context, _ tenants.Tenant, _ spaces.Space, _ mediaplane.ClientProviders, request mediaplane.PlacementRequest) (*mediaplane.Binding, error) {
	*b.asked = request.Node
	return nil, mediaplane.Placement{Reason: mediaplane.PlacementOverflowNoRoom}.OperatorNodeRefusal(request.Node)
}

// The node an operator names reaches placement, and its refusal asks the window controller for no extra node: the fleet
// has room elsewhere.
func TestARefusedOperatorNodeIsNoDemandForAnotherNode(t *testing.T) {
	ctx, pool := capacityWaitPool(t)
	tenant, space := accountTenantIntegrationID(t), newTestID(t)
	t.Cleanup(func() {
		for _, sql := range []string{"delete from sfu_pending_demand where tenant_id = $1", "delete from spaces where tenant_id = $1", "delete from tenants where id = $1"} {
			if _, err := pool.Exec(context.Background(), sql, tenant.Bytes()); err != nil {
				t.Errorf("remove fixture: %v", err)
			}
		}
	})
	if _, err := pool.Exec(ctx, "insert into tenants(id, name) values ($1, 'Operator node fixture')", tenant.Bytes()); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, "insert into spaces(id, name, tenant_id, slug, media_plane) values ($1, 'Operator node', $2, $3, $4)",
		space.Bytes(), tenant.Bytes(), "operator-node-"+space.String(), string(mediaplane.ProviderChalkSFU)); err != nil {
		t.Fatal(err)
	}
	var asked string
	service := episodes.NewService(NewEpisodeLifecycleRepositoryWithMediaBinding(pool, fullOperatorNode{&asked}))
	_, err := service.CreateEpisode(mediaplane.WithOperatorNode(ctx, "fra1-a"), episodes.CreateEpisodeInput{TenantID: tenant, SpaceID: space, Request: episodes.Request{Key: space.String()}})
	if !errors.Is(err, mediaplane.ErrPlaneUnavailable) || asked != "fra1-a" {
		t.Fatalf("placement was asked for %q and the Episode got %v, want fra1-a and an unavailable media plane", asked, err)
	}
	var rows int
	if err := pool.QueryRow(ctx, "select count(*) from sfu_pending_demand where tenant_id = $1", tenant.Bytes()).Scan(&rows); err != nil || rows != 0 {
		t.Fatalf("the refusal left %d pending demands (%v), want none", rows, err)
	}
}
