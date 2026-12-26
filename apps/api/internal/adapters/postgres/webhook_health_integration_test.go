package postgres

import (
	"context"
	"crypto/sha256"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/q9labs/chalk/apps/api/internal/webhooks"
)

// Health reads only open deliveries, because finished ones are almost the whole table. An open delivery counts in its
// own state and ages its journey; a finished one changes nothing.
func TestWebhookHealthCountsOnlyOpenDeliveries(t *testing.T) {
	pool := webhookIntegrationPool(t)
	ctx := context.Background()
	tenantID, eventID, journeyID := webhookIntegrationID(t), webhookIntegrationID(t), webhookIntegrationID(t)
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`insert into tenants(id,name) values($1,'Webhook health test')`, uuid(tenantID))
	cleanupWebhookTenant(t, pool, tenantID)
	body := []byte(`{}`)
	digest := sha256.Sum256(body)
	exec(`insert into webhook_events(id,tenant_id,event_name,api_version,occurred_at,body,body_sha256,semantic_transition_key,resource_type,resource_id,journey_id)
		values($1,$2,'participant.joined',1,now()-interval '20 days',$3,$4,'health','participant',$1,$5)`, uuid(eventID), uuid(tenantID), body, digest[:], uuid(journeyID))
	protector, err := webhooks.NewAESGCMProtector(make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	created, err := NewWebhookRepository(pool, protector).Create(ctx, webhooks.CreateInput{
		TenantID: tenantID, Name: "Health", URL: "https://example.com/hook", Enabled: true, APIVersion: 1, EventTypes: []string{"participant.joined"}, IdempotencyKey: "create-health-0001",
	})
	if err != nil {
		t.Fatal(err)
	}
	var revisionID pgtype.UUID
	if err := pool.QueryRow(ctx, `select id from webhook_endpoint_revisions where tenant_id=$1 and endpoint_id=$2`, uuid(tenantID), uuid(created.Endpoint.ID)).Scan(&revisionID); err != nil {
		t.Fatal(err)
	}
	repository := WebhookDispatchRepository{pool: pool}
	health := func() webhooks.HealthSnapshot {
		t.Helper()
		snapshot, err := repository.Health(ctx)
		if err != nil {
			t.Fatal(err)
		}
		return snapshot
	}
	var parent pgtype.UUID
	deliver := func(state, schedule string) {
		t.Helper()
		if err := pool.QueryRow(ctx, `insert into webhook_deliveries(id,tenant_id,event_id,endpoint_id,endpoint_revision_id,endpoint_revision,state,queued_journey_event_id,parent_delivery_id,
			next_attempt_at,terminal_at,terminal_journey_event_id,lease_token,lease_owner,lease_expires_at)
			select gen_random_uuid(),$1,$2,$3,$4,1,$5,gen_random_uuid(),$6,`+schedule+` returning id`,
			uuid(tenantID), uuid(eventID), uuid(created.Endpoint.ID), revisionID, state, parent).Scan(&parent); err != nil {
			t.Fatal(err)
		}
	}

	before := health()
	deliver("succeeded", `null,now(),gen_random_uuid(),null,null,null`)
	if after := health(); after.PendingDeliveries != before.PendingDeliveries || after.RetryWaitDeliveries != before.RetryWaitDeliveries || after.LeasedDeliveries != before.LeasedDeliveries {
		t.Fatalf("a finished delivery changed the health from %+v to %+v", before, after)
	}

	deliver("pending", `now()-interval '19 days',null,null,null,null,null`)
	deliver("retry_wait", `now()+interval '1 hour',null,null,null,null,null`)
	for range 4 {
		deliver("delivering", `null,null,null,gen_random_uuid(),'worker',now()+interval '1 minute'`)
	}
	after := health()
	if after.PendingDeliveries-before.PendingDeliveries != 1 || after.RetryWaitDeliveries-before.RetryWaitDeliveries != 1 || after.LeasedDeliveries-before.LeasedDeliveries != 4 {
		t.Fatalf("open deliveries counted as %+v, was %+v", after, before)
	}
	if after.EndpointFairnessThrottles-before.EndpointFairnessThrottles != 1 {
		t.Fatalf("one due delivery waits for an endpoint with four in flight, got %d more", after.EndpointFairnessThrottles-before.EndpointFairnessThrottles)
	}
	if days := after.OldestEligibleAge.Hours() / 24; days < 18.9 {
		t.Fatalf("oldest due delivery is %.1f days old, want at least 19", days)
	}
	if days := after.OldestUnterminatedAge.Hours() / 24; days < 19.9 {
		t.Fatalf("oldest unfinished journey is %.1f days old, want at least 20", days)
	}
}
