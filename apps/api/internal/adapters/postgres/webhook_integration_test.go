package postgres

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/webhooks"
)

func TestWebhookUserDeletionRequiresCompletedErasure(t *testing.T) {
	pool := webhookIntegrationPool(t)
	ctx := context.Background()
	tenantID := webhookIntegrationID(t)
	userID := webhookIntegrationID(t)
	eventID := webhookIntegrationID(t)
	journeyID := webhookIntegrationID(t)
	resourceID := webhookIntegrationID(t)
	if _, err := pool.Exec(ctx, `insert into tenants(id,name) values($1,'Webhook erasure test')`, uuid(tenantID)); err != nil {
		t.Fatal(err)
	}
	cleanupWebhookTenant(t, pool, tenantID)
	if _, err := pool.Exec(ctx, `insert into users(id,name,email) values($1,'Erasure subject',$2)`, uuid(userID), userID.String()+"@example.test"); err != nil {
		t.Fatal(err)
	}
	body := []byte(`{"participant":{"name":"private"}}`)
	digest := sha256.Sum256(body)
	if _, err := pool.Exec(ctx, `insert into webhook_events(id,tenant_id,event_name,api_version,occurred_at,body,body_sha256,semantic_transition_key,resource_type,resource_id,linked_user_id,journey_id) values($1,$2,'participant.joined',1,now(),$3,$4,$5,'participant',$6,$7,$8)`, uuid(eventID), uuid(tenantID), body, digest[:], "erasure:"+eventID.String(), uuid(resourceID), uuid(userID), uuid(journeyID)); err != nil {
		t.Fatal(err)
	}
	protector, err := webhooks.NewAESGCMProtector(make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	repository := NewWebhookRepository(pool, protector)
	created, err := repository.Create(ctx, webhooks.CreateInput{TenantID: tenantID, Name: "Erasure", URL: "https://example.com/hook", Enabled: true, APIVersion: 1, EventTypes: []string{"participant.joined"}, IdempotencyKey: "create-erasure-0001"})
	if err != nil {
		t.Fatal(err)
	}
	var revisionID pgtype.UUID
	if err := pool.QueryRow(ctx, `select id from webhook_endpoint_revisions where tenant_id=$1 and endpoint_id=$2 and revision=1`, uuid(tenantID), uuid(created.Endpoint.ID)).Scan(&revisionID); err != nil {
		t.Fatal(err)
	}
	succeededDeliveryID, pendingDeliveryID := webhookIntegrationID(t), webhookIntegrationID(t)
	succeededQueuedID, pendingQueuedID := webhookIntegrationID(t), webhookIntegrationID(t)
	for sequence, queuedID := range []utilities.ID{succeededQueuedID, pendingQueuedID} {
		if _, err := pool.Exec(ctx, `insert into observability_journey_events(event_id,journey_id,sequence,occurred_at,name,phase,state,origin_kind,first_observed_layer,upstream_visibility,attributes) values($1,$2,$3,now(),'webhook.delivery.queued','webhook','queued','server','api','visible','{}')`, uuid(queuedID), uuid(journeyID), int64(sequence+1)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := pool.Exec(ctx, `insert into webhook_deliveries(id,tenant_id,event_id,endpoint_id,endpoint_revision_id,endpoint_revision,state,attempt_count,terminal_at,queued_journey_event_id) values($1,$2,$3,$4,$5,1,'succeeded',1,now(),$6)`, uuid(succeededDeliveryID), uuid(tenantID), uuid(eventID), uuid(created.Endpoint.ID), revisionID, uuid(succeededQueuedID)); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `insert into webhook_deliveries(id,tenant_id,event_id,endpoint_id,endpoint_revision_id,endpoint_revision,state,next_attempt_at,queued_journey_event_id,parent_delivery_id) values($1,$2,$3,$4,$5,1,'pending',now(),$6,$7)`, uuid(pendingDeliveryID), uuid(tenantID), uuid(eventID), uuid(created.Endpoint.ID), revisionID, uuid(pendingQueuedID), uuid(succeededDeliveryID)); err != nil {
		t.Fatal(err)
	}
	succeededAttemptID := webhookIntegrationID(t)
	if _, err := pool.Exec(ctx, `insert into webhook_delivery_attempts(id,tenant_id,delivery_id,attempt_number,started_at,finished_at,latency_milliseconds,outcome,http_status) values($1,$2,$3,1,now()-interval '1 second',now(),1000,'succeeded',204)`, uuid(succeededAttemptID), uuid(tenantID), uuid(succeededDeliveryID)); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `delete from users where id=$1`, uuid(userID)); err == nil {
		t.Fatal("user deletion succeeded while retained signed participant payload was still linked")
	}
	if err := repository.EraseUserWebhookEvents(ctx, userID); err != nil {
		t.Fatalf("erase webhook events: %v", err)
	}
	var bodyMissing, erased, unlinked bool
	if err := pool.QueryRow(ctx, `select body is null,erased_at is not null,linked_user_id is null from webhook_events where tenant_id=$1 and id=$2`, uuid(tenantID), uuid(eventID)).Scan(&bodyMissing, &erased, &unlinked); err != nil {
		t.Fatal(err)
	}
	if !bodyMissing || !erased || !unlinked {
		t.Fatalf("erased event body_missing=%t erased=%t unlinked=%t", bodyMissing, erased, unlinked)
	}
	var succeededState, pendingState, attemptOutcome string
	if err := pool.QueryRow(ctx, `select state from webhook_deliveries where tenant_id=$1 and id=$2`, uuid(tenantID), uuid(succeededDeliveryID)).Scan(&succeededState); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `select state from webhook_deliveries where tenant_id=$1 and id=$2`, uuid(tenantID), uuid(pendingDeliveryID)).Scan(&pendingState); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `select outcome from webhook_delivery_attempts where tenant_id=$1 and id=$2`, uuid(tenantID), uuid(succeededAttemptID)).Scan(&attemptOutcome); err != nil {
		t.Fatal(err)
	}
	var erasedJourneyCount int
	if err := pool.QueryRow(ctx, `select count(*) from observability_journey_events where journey_id=$1 and name='webhook.delivery.erased'`, uuid(journeyID)).Scan(&erasedJourneyCount); err != nil {
		t.Fatal(err)
	}
	if succeededState != "succeeded" || pendingState != "erased" || attemptOutcome != "succeeded" || erasedJourneyCount != 1 {
		t.Fatalf("states succeeded=%q pending=%q attempt=%q erased_journeys=%d", succeededState, pendingState, attemptOutcome, erasedJourneyCount)
	}
	if _, err := pool.Exec(ctx, `delete from users where id=$1`, uuid(userID)); err != nil {
		t.Fatalf("delete user after erasure: %v", err)
	}
}

func TestWebhookConcurrentFirstEndpointCreatesSerializeTenantState(t *testing.T) {
	pool := webhookIntegrationPool(t)
	ctx := context.Background()
	tenantID := webhookIntegrationID(t)
	if _, err := pool.Exec(ctx, `insert into tenants(id,name) values($1,'Webhook create race test')`, uuid(tenantID)); err != nil {
		t.Fatal(err)
	}
	cleanupWebhookTenant(t, pool, tenantID)
	protector, err := webhooks.NewAESGCMProtector(make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	repository := NewWebhookRepository(pool, protector)
	started := time.Now()
	const creates = 8
	errorsByCreate := make(chan error, creates)
	var group sync.WaitGroup
	for index := 0; index < creates; index++ {
		index := index
		group.Add(1)
		go func() {
			defer group.Done()
			_, createErr := repository.Create(ctx, webhooks.CreateInput{TenantID: tenantID, Name: fmt.Sprintf("Endpoint %d", index), URL: fmt.Sprintf("https://example.com/hook/%d", index), Enabled: true, APIVersion: 1, EventTypes: []string{"space.created"}, IdempotencyKey: fmt.Sprintf("first-create-%04d", index)})
			errorsByCreate <- createErr
		}()
	}
	group.Wait()
	close(errorsByCreate)
	for createErr := range errorsByCreate {
		if createErr != nil {
			t.Fatal(createErr)
		}
	}
	var tenantStateCount, endpointCount int
	if err := pool.QueryRow(ctx, `select (select count(*) from webhook_tenant_state where tenant_id=$1),(select count(*) from webhook_endpoints where tenant_id=$1)`, uuid(tenantID)).Scan(&tenantStateCount, &endpointCount); err != nil {
		t.Fatal(err)
	}
	if tenantStateCount != 1 || endpointCount != creates {
		t.Fatalf("tenant state rows=%d endpoints=%d, want 1/%d", tenantStateCount, endpointCount, creates)
	}
	t.Logf("serialized %d concurrent first-Endpoint creates in %s (correctness timing only; not a launch-load SLO)", creates, time.Since(started))
}

func TestWebhookDispatchClaimRetryCompleteAndLeaseRecovery(t *testing.T) {
	pool := webhookIntegrationPool(t)
	ctx := context.Background()
	tenantID := webhookIntegrationID(t)
	if _, err := pool.Exec(ctx, `insert into tenants(id,name) values($1,'Webhook dispatch test')`, uuid(tenantID)); err != nil {
		t.Fatal(err)
	}
	cleanupWebhookTenant(t, pool, tenantID)
	protector, _ := webhooks.NewAESGCMProtector(make([]byte, 32))
	repository := NewWebhookRepository(pool, protector)
	created, err := repository.Create(ctx, webhooks.CreateInput{TenantID: tenantID, Name: "Dispatch", URL: "https://example.com/hook", Enabled: true, APIVersion: 1, EventTypes: []string{"space.created"}, IdempotencyKey: "create-dispatch-0001"})
	if err != nil {
		t.Fatal(err)
	}
	first, err := repository.Test(ctx, tenantID, created.Endpoint.ID, "test-dispatch-00001", webhooks.EventMetadata{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `update webhook_deliveries set next_attempt_at='2000-01-01T00:00:00Z' where tenant_id=$1 and id=$2`, uuid(tenantID), uuid(first.DeliveryID)); err != nil {
		t.Fatal(err)
	}
	dispatch := NewWebhookDispatchRepository(pool)
	claims, err := dispatch.Claim(ctx, "worker-a", 1, time.Minute)
	if err != nil || len(claims) != 1 || claims[0].DeliveryID != first.DeliveryID || claims[0].AttemptNumber != 1 {
		t.Fatalf("first claims=%#v error=%v", claims, err)
	}
	finished := time.Now().UTC()
	if err := dispatch.Complete(ctx, claims[0], webhooks.AttemptResult{Retryable: true, HTTPStatus: 503, ErrorCode: "http_5xx", Latency: 25 * time.Millisecond, FinishedAt: finished}); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `update webhook_deliveries set next_attempt_at='2000-01-01T00:00:00Z' where tenant_id=$1 and id=$2`, uuid(tenantID), uuid(first.DeliveryID)); err != nil {
		t.Fatal(err)
	}
	claims, err = dispatch.Claim(ctx, "worker-b", 1, time.Minute)
	if err != nil || len(claims) != 1 || claims[0].AttemptNumber != 2 {
		t.Fatalf("retry claims=%#v error=%v", claims, err)
	}
	if err := dispatch.Complete(ctx, claims[0], webhooks.AttemptResult{Success: true, HTTPStatus: 204, Latency: 15 * time.Millisecond, FinishedAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	var state string
	var attempts int
	var terminalSet bool
	if err := pool.QueryRow(ctx, `select state,attempt_count,terminal_journey_event_id is not null from webhook_deliveries where tenant_id=$1 and id=$2`, uuid(tenantID), uuid(first.DeliveryID)).Scan(&state, &attempts, &terminalSet); err != nil {
		t.Fatal(err)
	}
	if state != "succeeded" || attempts != 2 || !terminalSet {
		t.Fatalf("completed state=%q attempts=%d terminal=%t", state, attempts, terminalSet)
	}

	second, err := repository.Test(ctx, tenantID, created.Endpoint.ID, "test-recovery-00001", webhooks.EventMetadata{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `update webhook_deliveries set next_attempt_at='2000-01-01T00:00:00Z' where tenant_id=$1 and id=$2`, uuid(tenantID), uuid(second.DeliveryID)); err != nil {
		t.Fatal(err)
	}
	claims, err = dispatch.Claim(ctx, "worker-crashed", 1, time.Second)
	if err != nil || len(claims) != 1 || claims[0].DeliveryID != second.DeliveryID {
		t.Fatalf("recovery claim=%#v error=%v", claims, err)
	}
	if _, err := pool.Exec(ctx, `update webhook_deliveries set lease_expires_at=now()-interval '1 second' where tenant_id=$1 and id=$2`, uuid(tenantID), uuid(second.DeliveryID)); err != nil {
		t.Fatal(err)
	}
	recovered, err := dispatch.RecoverExpired(ctx)
	if err != nil || recovered < 1 {
		t.Fatalf("recovered=%d error=%v", recovered, err)
	}
	var attemptOutcome string
	if err := pool.QueryRow(ctx, `select d.state,a.outcome from webhook_deliveries d join webhook_delivery_attempts a on a.tenant_id=d.tenant_id and a.delivery_id=d.id where d.tenant_id=$1 and d.id=$2`, uuid(tenantID), uuid(second.DeliveryID)).Scan(&state, &attemptOutcome); err != nil {
		t.Fatal(err)
	}
	if state != "retry_wait" || attemptOutcome != "lease_expired" {
		t.Fatalf("recovered state=%q attempt=%q", state, attemptOutcome)
	}
}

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

func TestWebhookSecretRotationOverlapImmediateRevocationAndMutationFencing(t *testing.T) {
	pool := webhookIntegrationPool(t)
	ctx := context.Background()
	tenantID := webhookIntegrationID(t)
	if _, err := pool.Exec(ctx, `insert into tenants(id,name) values($1,'Webhook mutation fence test')`, uuid(tenantID)); err != nil {
		t.Fatal(err)
	}
	cleanupWebhookTenant(t, pool, tenantID)
	protector, _ := webhooks.NewAESGCMProtector(make([]byte, 32))
	repository := NewWebhookRepository(pool, protector)
	created, err := repository.Create(ctx, webhooks.CreateInput{TenantID: tenantID, Name: "Rotate", URL: "https://example.com/old", Enabled: true, APIVersion: 1, EventTypes: []string{"space.created"}, IdempotencyKey: "create-rotation-0001"})
	if err != nil {
		t.Fatal(err)
	}
	rotated, err := repository.RotateSecret(ctx, tenantID, created.Endpoint.ID, false, "rotate-overlap-0001")
	if err != nil || rotated.PreviousSecretExpiresAt == nil || rotated.Revision != 1 {
		t.Fatalf("overlap rotation=%#v error=%v", rotated, err)
	}
	var currentCiphertext, previousCiphertext []byte
	var previousSet bool
	if err := pool.QueryRow(ctx, `select current_secret_ciphertext,previous_secret_ciphertext,previous_secret_expires_at is not null from webhook_endpoints where tenant_id=$1 and id=$2`, uuid(tenantID), uuid(created.Endpoint.ID)).Scan(&currentCiphertext, &previousCiphertext, &previousSet); err != nil {
		t.Fatal(err)
	}
	oldRaw, _ := base64.StdEncoding.DecodeString(strings.TrimPrefix(created.Secret, "whsec_"))
	newRaw, _ := base64.StdEncoding.DecodeString(strings.TrimPrefix(rotated.Secret, "whsec_"))
	oldPlaintext, oldErr := protector.Unprotect(webhooks.SecretScope(tenantID, created.Endpoint.ID), previousCiphertext)
	newPlaintext, newErr := protector.Unprotect(webhooks.SecretScope(tenantID, created.Endpoint.ID), currentCiphertext)
	if !previousSet || oldErr != nil || newErr != nil || !slices.Equal(oldPlaintext, oldRaw) || !slices.Equal(newPlaintext, newRaw) {
		t.Fatal("rotation overlap did not retain old and current signing material")
	}
	delivery, err := repository.Test(ctx, tenantID, created.Endpoint.ID, "test-rotate-fence-01", webhooks.EventMetadata{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `update webhook_deliveries set next_attempt_at='1800-01-01T00:00:00Z' where tenant_id=$1 and id=$2`, uuid(tenantID), uuid(delivery.DeliveryID)); err != nil {
		t.Fatal(err)
	}
	dispatch := NewWebhookDispatchRepository(pool)
	claims, err := dispatch.Claim(ctx, "rotation-worker-old", 1, time.Minute)
	if err != nil || len(claims) != 1 || claims[0].DeliveryID != delivery.DeliveryID {
		t.Fatalf("pre-rotation claim=%#v error=%v", claims, err)
	}
	oldClaim := claims[0]
	immediate, err := repository.RotateSecret(ctx, tenantID, created.Endpoint.ID, true, "rotate-immediate-001")
	if err != nil || immediate.Revision != 1 {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `select previous_secret_ciphertext is not null or previous_secret_expires_at is not null from webhook_endpoints where tenant_id=$1 and id=$2`, uuid(tenantID), uuid(created.Endpoint.ID)).Scan(&previousSet); err != nil {
		t.Fatal(err)
	}
	if previousSet {
		t.Fatal("immediate rotation retained previous signing material")
	}
	if err := dispatch.Complete(ctx, oldClaim, webhooks.AttemptResult{Success: true, HTTPStatus: 204, FinishedAt: time.Now().UTC()}); !errors.Is(err, webhooks.ErrDeliveryLeaseLost) {
		t.Fatalf("old signing claim completion error=%v, want lease lost", err)
	}
	if _, err := pool.Exec(ctx, `update webhook_deliveries set next_attempt_at='1800-01-01T00:00:00Z' where tenant_id=$1 and id=$2`, uuid(tenantID), uuid(delivery.DeliveryID)); err != nil {
		t.Fatal(err)
	}
	claims, err = dispatch.Claim(ctx, "rotation-worker-new", 1, time.Minute)
	if err != nil || len(claims) != 1 || claims[0].DeliveryID != delivery.DeliveryID || claims[0].AttemptNumber != 2 {
		t.Fatalf("post-rotation claim=%#v error=%v", claims, err)
	}
	if len(claims[0].PreviousSecretCiphertext) != 0 {
		t.Fatal("post-rotation retry retained previous signing material")
	}
	immediateRaw, _ := base64.StdEncoding.DecodeString(strings.TrimPrefix(immediate.Secret, "whsec_"))
	immediatePlaintext, err := protector.Unprotect(webhooks.SecretScope(tenantID, created.Endpoint.ID), claims[0].CurrentSecretCiphertext)
	if err != nil || !slices.Equal(immediatePlaintext, immediateRaw) {
		t.Fatal("post-rotation retry did not load the new signing secret")
	}
	if err := dispatch.Complete(ctx, claims[0], webhooks.AttemptResult{Success: true, HTTPStatus: 204, FinishedAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}

	delivery, err = repository.Test(ctx, tenantID, created.Endpoint.ID, "test-disable-000001", webhooks.EventMetadata{})
	if err != nil {
		t.Fatal(err)
	}
	enabled := false
	if _, err := repository.Patch(ctx, tenantID, created.Endpoint.ID, webhooks.PatchInput{Enabled: &enabled, ExpectedRevision: immediate.Revision, IdempotencyKey: "disable-fence-0001"}, "", ""); err != nil {
		t.Fatal(err)
	}
	var deliveryState string
	if err := pool.QueryRow(ctx, `select state from webhook_deliveries where tenant_id=$1 and id=$2`, uuid(tenantID), uuid(delivery.DeliveryID)).Scan(&deliveryState); err != nil {
		t.Fatal(err)
	}
	if deliveryState != "canceled" {
		t.Fatalf("disabled delivery state=%q, want canceled", deliveryState)
	}
}

func TestWebhookProducerNoBackfillRollbackAndAtomicFanout(t *testing.T) {
	pool := webhookIntegrationPool(t)
	ctx := context.Background()
	tenantID, resourceID := webhookIntegrationID(t), webhookIntegrationID(t)
	if _, err := pool.Exec(ctx, `insert into tenants(id,name) values($1,'Webhook producer atomicity test')`, uuid(tenantID)); err != nil {
		t.Fatal(err)
	}
	cleanupWebhookTenant(t, pool, tenantID)
	production := func(key string) webhookProduction {
		return webhookProduction{TenantID: tenantID, EventName: "space.created", SemanticKey: key, ResourceType: "space", ResourceID: resourceID, OccurredAt: time.Now().UTC(), Body: func(metadata webhooks.EventMetadata) ([]byte, [32]byte, error) {
			body := []byte(`{"event":"space.created"}`)
			return body, sha256.Sum256(body), nil
		}}
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	metric, err := fanoutWebhookEvent(ctx, tx, production("no-target-no-backfill"))
	if err != nil || metric.Fanout != 0 {
		t.Fatalf("no-target fanout=%d error=%v", metric.Fanout, err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	protector, _ := webhooks.NewAESGCMProtector(make([]byte, 32))
	repository := NewWebhookRepository(pool, protector)
	if _, err := repository.Create(ctx, webhooks.CreateInput{TenantID: tenantID, Name: "Producer", URL: "https://example.com/hook", Enabled: true, APIVersion: 1, EventTypes: []string{"space.created"}, IdempotencyKey: "create-producer-0001"}); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := pool.QueryRow(ctx, `select count(*) from webhook_events where tenant_id=$1`, uuid(tenantID)).Scan(&count); err != nil || count != 0 {
		t.Fatalf("backfilled events=%d error=%v", count, err)
	}
	tx, _ = pool.Begin(ctx)
	metric, err = fanoutWebhookEvent(ctx, tx, production("rolled-back"))
	if err != nil || metric.Fanout != 1 {
		t.Fatalf("rollback fanout=%d error=%v", metric.Fanout, err)
	}
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `select count(*) from webhook_events where tenant_id=$1 and semantic_transition_key='rolled-back'`, uuid(tenantID)).Scan(&count); err != nil || count != 0 {
		t.Fatalf("rolled-back events=%d error=%v", count, err)
	}
	tx, _ = pool.Begin(ctx)
	metric, err = fanoutWebhookEvent(ctx, tx, production("committed"))
	if err != nil || metric.Fanout != 1 {
		t.Fatalf("committed fanout=%d error=%v", metric.Fanout, err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	var events, deliveries int
	if err := pool.QueryRow(ctx, `select (select count(*) from webhook_events where tenant_id=$1 and semantic_transition_key='committed'),(select count(*) from webhook_deliveries where tenant_id=$1)`, uuid(tenantID)).Scan(&events, &deliveries); err != nil {
		t.Fatal(err)
	}
	if events != 1 || deliveries != 1 {
		t.Fatalf("atomic rows events=%d deliveries=%d", events, deliveries)
	}
}

func TestWebhookCleanupEnforcesRetentionAndDestroysExpiredSecrets(t *testing.T) {
	pool := webhookIntegrationPool(t)
	ctx := context.Background()
	tenantID := webhookIntegrationID(t)
	if _, err := pool.Exec(ctx, `insert into tenants(id,name) values($1,'Webhook cleanup test')`, uuid(tenantID)); err != nil {
		t.Fatal(err)
	}
	cleanupWebhookTenant(t, pool, tenantID)
	protector, _ := webhooks.NewAESGCMProtector(make([]byte, 32))
	repository := NewWebhookRepository(pool, protector)
	created, err := repository.Create(ctx, webhooks.CreateInput{TenantID: tenantID, Name: "Cleanup", URL: "https://example.com/hook", Enabled: true, APIVersion: 1, EventTypes: []string{"space.created"}, IdempotencyKey: "create-cleanup-0001"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repository.RotateSecret(ctx, tenantID, created.Endpoint.ID, false, "rotate-cleanup-0001"); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `update webhook_endpoints set previous_secret_expires_at=now()-interval '1 second' where tenant_id=$1 and id=$2`, uuid(tenantID), uuid(created.Endpoint.ID)); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `update webhook_idempotency_records set created_at=now()-interval '2 days',expires_at=now()-interval '1 day' where tenant_id=$1`, uuid(tenantID)); err != nil {
		t.Fatal(err)
	}
	expired, err := repository.Test(ctx, tenantID, created.Endpoint.ID, "test-retention-0001", webhooks.EventMetadata{})
	if err != nil {
		t.Fatal(err)
	}
	var expiredJourneyID pgtype.UUID
	if err := pool.QueryRow(ctx, `update webhook_events set occurred_at=now()-interval '31 days' where tenant_id=$1 and id=$2 returning journey_id`, uuid(tenantID), uuid(expired.EventID)).Scan(&expiredJourneyID); err != nil {
		t.Fatal(err)
	}
	dispatch := NewWebhookDispatchRepository(pool)
	if err := dispatch.Cleanup(ctx); err != nil {
		t.Fatal(err)
	}
	var previousMissing, cachedBodiesMissing bool
	if err := pool.QueryRow(ctx, `select previous_secret_ciphertext is null and previous_secret_expires_at is null,not exists(select 1 from webhook_idempotency_records where tenant_id=$1 and expires_at<now() and response_ciphertext is not null) from webhook_endpoints where tenant_id=$1 and id=$2`, uuid(tenantID), uuid(created.Endpoint.ID)).Scan(&previousMissing, &cachedBodiesMissing); err != nil {
		t.Fatal(err)
	}
	if !previousMissing || !cachedBodiesMissing {
		t.Fatalf("previous_missing=%t cached_bodies_missing=%t", previousMissing, cachedBodiesMissing)
	}
	var retainedRows, terminalJourneys int
	var terminalAttributes []byte
	if err := pool.QueryRow(ctx, `select (select count(*) from webhook_events where tenant_id=$1 and id=$2)+(select count(*) from webhook_deliveries where tenant_id=$1 and id=$3)`, uuid(tenantID), uuid(expired.EventID), uuid(expired.DeliveryID)).Scan(&retainedRows); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `select count(*) from observability_journey_events where journey_id=$1 and name='webhook.delivery.exhausted' and phase='terminal' and state='exhausted'`, expiredJourneyID).Scan(&terminalJourneys); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `select attributes from observability_journey_events where journey_id=$1 and name='webhook.delivery.exhausted' order by occurred_at desc limit 1`, expiredJourneyID).Scan(&terminalAttributes); err != nil {
		t.Fatal(err)
	}
	if retainedRows != 0 || terminalJourneys != 1 || !strings.Contains(string(terminalAttributes), `"error_code": "retention_expired"`) {
		t.Fatalf("retained rows=%d terminal journeys=%d attributes=%s", retainedRows, terminalJourneys, terminalAttributes)
	}
	if strings.Contains(string(terminalAttributes), "example.com") || strings.Contains(string(terminalAttributes), "whsec_") {
		t.Fatalf("retention journey exposed signing content: %s", terminalAttributes)
	}
}

func TestWebhookTargetReplacementAndDeleteFenceQueuedDeliveries(t *testing.T) {
	pool := webhookIntegrationPool(t)
	ctx := context.Background()
	tenantID := webhookIntegrationID(t)
	if _, err := pool.Exec(ctx, `insert into tenants(id,name) values($1,'Webhook target fence test')`, uuid(tenantID)); err != nil {
		t.Fatal(err)
	}
	cleanupWebhookTenant(t, pool, tenantID)
	protector, _ := webhooks.NewAESGCMProtector(make([]byte, 32))
	repository := NewWebhookRepository(pool, protector)
	created, err := repository.Create(ctx, webhooks.CreateInput{TenantID: tenantID, Name: "Fence", URL: "https://example.com/old", Enabled: true, APIVersion: 1, EventTypes: []string{"space.created"}, IdempotencyKey: "create-fence-00001"})
	if err != nil {
		t.Fatal(err)
	}
	oldDelivery, err := repository.Test(ctx, tenantID, created.Endpoint.ID, "test-old-target-001", webhooks.EventMetadata{})
	if err != nil {
		t.Fatal(err)
	}
	newURL := "https://example.com/new"
	patched, err := repository.Patch(ctx, tenantID, created.Endpoint.ID, webhooks.PatchInput{URL: &newURL, ExpectedRevision: 1, IdempotencyKey: "replace-target-001"}, newURL, "https://example.com/***")
	if err != nil {
		t.Fatal(err)
	}
	var oldState string
	var oldURLDestroyed bool
	if err := pool.QueryRow(ctx, `select d.state,r.url_ciphertext is null and r.url_destroyed_at is not null from webhook_deliveries d join webhook_endpoint_revisions r on r.tenant_id=d.tenant_id and r.id=d.endpoint_revision_id where d.tenant_id=$1 and d.id=$2`, uuid(tenantID), uuid(oldDelivery.DeliveryID)).Scan(&oldState, &oldURLDestroyed); err != nil {
		t.Fatal(err)
	}
	if oldState != "canceled" || !oldURLDestroyed {
		t.Fatalf("replaced target delivery=%q old_url_destroyed=%t", oldState, oldURLDestroyed)
	}
	newDelivery, err := repository.Test(ctx, tenantID, created.Endpoint.ID, "test-new-target-001", webhooks.EventMetadata{})
	if err != nil {
		t.Fatal(err)
	}
	if err := repository.Delete(ctx, tenantID, created.Endpoint.ID, patched.Revision, "delete-fence-0001"); err != nil {
		t.Fatal(err)
	}
	var secretsDestroyed, targetsDestroyed bool
	if err := pool.QueryRow(ctx, `select d.state,e.current_secret_ciphertext is null and e.previous_secret_ciphertext is null,bool_and(r.url_ciphertext is null and r.url_destroyed_at is not null) from webhook_deliveries d join webhook_endpoints e on e.tenant_id=d.tenant_id and e.id=d.endpoint_id join webhook_endpoint_revisions r on r.tenant_id=e.tenant_id and r.endpoint_id=e.id where d.tenant_id=$1 and d.id=$2 group by d.state,e.current_secret_ciphertext,e.previous_secret_ciphertext`, uuid(tenantID), uuid(newDelivery.DeliveryID)).Scan(&oldState, &secretsDestroyed, &targetsDestroyed); err != nil {
		t.Fatal(err)
	}
	if oldState != "canceled" || !secretsDestroyed || !targetsDestroyed {
		t.Fatalf("deleted target delivery=%q secrets_destroyed=%t targets_destroyed=%t", oldState, secretsDestroyed, targetsDestroyed)
	}
}

func cleanupWebhookTenant(t *testing.T, pool *pgxpool.Pool, tenantID utilities.ID) {
	t.Helper()
	t.Cleanup(func() {
		ctx := context.Background()

		if _, err := pool.Exec(ctx, `delete from tenants where id=$1`, uuid(tenantID)); err != nil {
			t.Errorf("delete webhook tenant: %v", err)
		}
	})
}

func webhookIntegrationPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	databaseURL := os.Getenv("CHALK_WEBHOOK_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("CHALK_WEBHOOK_TEST_DATABASE_URL is not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	t.Cleanup(cancel)
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if err := pool.Ping(ctx); err != nil {
		t.Fatal(err)
	}
	return pool
}

func webhookIntegrationID(t *testing.T) utilities.ID {
	t.Helper()
	value, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	return value
}
