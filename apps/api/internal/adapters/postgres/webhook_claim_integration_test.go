package postgres

import (
	"context"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/webhooks"
)

// Replicas that claim at the same time must not lease a delivery twice or pass 4 active per endpoint and 20 per tenant,
// and an endpoint's deliveries leave in the order they came due.
func TestWebhookConcurrentClaimsKeepCapsAndDueOrder(t *testing.T) {
	const endpoints, perEndpoint, claimers = 6, 12, 4
	pool := webhookIntegrationPool(t)
	ctx := context.Background()
	tenantID := webhookIntegrationID(t)
	if _, err := pool.Exec(ctx, `insert into tenants(id,name) values($1,'Webhook claim test')`, uuid(tenantID)); err != nil {
		t.Fatal(err)
	}
	cleanupWebhookTenant(t, pool, tenantID)
	protector, _ := webhooks.NewAESGCMProtector(make([]byte, 32))
	repository := NewWebhookRepository(pool, protector)
	due := map[utilities.ID][]utilities.ID{}
	for endpoint := range endpoints {
		created, err := repository.Create(ctx, webhooks.CreateInput{TenantID: tenantID, Name: "Claims", URL: "https://example.com/hook", Enabled: true, APIVersion: 1, EventTypes: []string{"space.created"}, IdempotencyKey: fmt.Sprintf("create-claims-%04d", endpoint)})
		if err != nil {
			t.Fatal(err)
		}
		for index := range perEndpoint {
			delivery, err := repository.Test(ctx, tenantID, created.Endpoint.ID, fmt.Sprintf("test-claims-%04d-%04d", endpoint, index), webhooks.EventMetadata{})
			if err != nil {
				t.Fatal(err)
			}
			// The first created is due last, so creation order cannot pass for due order.
			if _, err := pool.Exec(ctx, `update webhook_deliveries set next_attempt_at='2000-01-02T00:00:00Z'::timestamptz-make_interval(secs=>$3) where tenant_id=$1 and id=$2`, uuid(tenantID), uuid(delivery.DeliveryID), index); err != nil {
				t.Fatal(err)
			}
			due[created.Endpoint.ID] = append([]utilities.ID{delivery.DeliveryID}, due[created.Endpoint.ID]...)
		}
	}
	dispatch := NewWebhookDispatchRepository(pool)
	claimed := map[utilities.ID][]utilities.ID{}
	for total := 0; total < endpoints*perEndpoint; {
		results := make(chan []webhooks.Claim, claimers)
		for claimer := range claimers {
			go func() {
				claims, err := dispatch.Claim(ctx, fmt.Sprintf("worker-%d", claimer), 20, time.Minute)
				if err != nil {
					t.Errorf("claim: %v", err)
				}
				results <- claims
			}()
		}
		var round []webhooks.Claim
		for range claimers {
			for _, claim := range <-results {
				if claim.TenantID == tenantID {
					round = append(round, claim)
				}
			}
		}
		active := map[utilities.ID]int{}
		for _, claim := range round {
			active[claim.EndpointID]++
			claimed[claim.EndpointID] = append(claimed[claim.EndpointID], claim.DeliveryID)
			if claim.AttemptNumber != 1 {
				t.Errorf("delivery %s was claimed %d times", claim.DeliveryID, claim.AttemptNumber)
			}
		}
		if len(round) == 0 || len(round) > 20 {
			t.Fatalf("claimed %d deliveries at once, want 1 to 20", len(round))
		}
		for endpointID, count := range active {
			first := due[endpointID][:count]
			due[endpointID] = due[endpointID][count:]
			got := claimed[endpointID][len(claimed[endpointID])-count:]
			slices.SortFunc(got, func(a, b utilities.ID) int { return slices.Index(first, a) - slices.Index(first, b) })
			if count > 4 || !slices.Equal(got, first) {
				t.Fatalf("endpoint claimed %d deliveries %v, want at most 4 and the first due %v", count, got, first)
			}
		}
		for _, claim := range round {
			if err := dispatch.Complete(ctx, claim, webhooks.AttemptResult{Success: true, HTTPStatus: 204, FinishedAt: time.Now().UTC()}); err != nil {
				t.Fatal(err)
			}
		}
		total += len(round)
	}
}
