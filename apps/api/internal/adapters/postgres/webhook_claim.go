package postgres

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/webhooks"
)

func (r WebhookDispatchRepository) Claim(ctx context.Context, owner string, batch int, lease time.Duration) ([]webhooks.Claim, error) {
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	token, err := utilities.NewID()
	if err != nil {
		return nil, err
	}
	leaseSeconds := int32(lease.Round(time.Second) / time.Second)
	if leaseSeconds < 1 {
		leaseSeconds = 1
	}
	queries := sqlc.New(tx)
	targets, err := queries.LockDueWebhookTenants(ctx, int32(batch))
	if err != nil {
		return nil, fmt.Errorf("lock due webhook tenants: %w", err)
	}
	if len(targets) == 0 {
		return nil, nil
	}
	tenantIDs, endpointIDs := make([]pgtype.UUID, len(targets)), make([]pgtype.UUID, len(targets))
	for index, target := range targets {
		tenantIDs[index], endpointIDs[index] = target.TenantID, target.EndpointID
	}
	rows, err := queries.ClaimWebhookDeliveries(ctx, sqlc.ClaimWebhookDeliveriesParams{TenantIds: tenantIDs, EndpointIds: endpointIDs, BatchSize: int32(batch), LeaseToken: uuid(token), LeaseOwner: text(&owner), LeaseDurationSeconds: leaseSeconds})
	if err != nil {
		return nil, fmt.Errorf("claim webhook deliveries: %w", err)
	}
	claimedTenants := make([]pgtype.UUID, 0, len(rows))
	claims := make([]webhooks.Claim, 0, len(rows))
	for _, row := range rows {
		claim, err := startWebhookAttempt(ctx, tx, row, token)
		if err != nil {
			return nil, err
		}
		claims = append(claims, claim)
		claimedTenants = append(claimedTenants, row.TenantID)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	if err := sqlc.New(r.pool).TouchClaimedWebhookTenants(ctx, claimedTenants); err != nil {
		return claims, fmt.Errorf("reorder claimed webhook tenants: %w", err)
	}
	return claims, nil
}

// startWebhookAttempt records the attempt a claimed delivery begins and loads what sending it needs.
func startWebhookAttempt(ctx context.Context, tx pgx.Tx, delivery sqlc.WebhookDelivery, token utilities.ID) (webhooks.Claim, error) {
	attemptID, err := utilities.NewID()
	if err != nil {
		return webhooks.Claim{}, err
	}
	if _, err := tx.Exec(ctx, `insert into webhook_delivery_attempts (id,tenant_id,delivery_id,attempt_number,started_at,outcome) values ($1,$2,$3,$4,now(),'started')`, uuid(attemptID), delivery.TenantID, delivery.ID, delivery.AttemptCount); err != nil {
		return webhooks.Claim{}, err
	}
	claim, err := loadWebhookClaim(ctx, tx, delivery, token)
	if err != nil {
		return webhooks.Claim{}, err
	}
	claim.AttemptID = attemptID
	claim.AttemptJourneyEventID, err = utilities.NewID()
	if err != nil {
		return webhooks.Claim{}, err
	}
	if err := insertWebhookJourneyEvent(ctx, tx, claim.AttemptJourneyEventID, claim.JourneyID, int64(2+claim.AttemptNumber*2), "webhook.delivery.attempt_started", "started", claim.AttemptParentJourneyEventID, "", "", map[string]any{"attempt_number": claim.AttemptNumber, "delivery_id": claim.DeliveryID.String()}); err != nil {
		return webhooks.Claim{}, err
	}
	return claim, nil
}

func loadWebhookClaim(ctx context.Context, tx pgx.Tx, delivery sqlc.WebhookDelivery, token utilities.ID) (webhooks.Claim, error) {
	var occurredAt pgtype.Timestamptz
	var eventName string
	var apiVersion int32
	var body, urlCiphertext, currentSecret, previousSecret []byte
	var previousExpires pgtype.Timestamptz
	var journeyID pgtype.UUID
	var traceID, spanID pgtype.Text
	err := tx.QueryRow(ctx, `select e.occurred_at,e.event_name,e.api_version,e.body,r.url_ciphertext,p.current_secret_ciphertext,p.previous_secret_ciphertext,p.previous_secret_expires_at,q.journey_id,e.producing_trace_id,e.producing_span_id from webhook_events e join webhook_endpoint_revisions r on r.tenant_id=e.tenant_id join webhook_endpoints p on p.tenant_id=r.tenant_id and p.id=r.endpoint_id join observability_journey_events q on q.event_id=$5 where e.tenant_id=$1 and e.id=$2 and r.id=$3 and p.id=$4 and e.erased_at is null and r.url_destroyed_at is null and p.deleted_at is null and p.enabled`, delivery.TenantID, delivery.EventID, delivery.EndpointRevisionID, delivery.EndpointID, delivery.QueuedJourneyEventID).Scan(&occurredAt, &eventName, &apiVersion, &body, &urlCiphertext, &currentSecret, &previousSecret, &previousExpires, &journeyID, &traceID, &spanID)
	if err != nil {
		return webhooks.Claim{}, fmt.Errorf("load webhook claim: %w", err)
	}
	parentID := id(delivery.QueuedJourneyEventID)
	if delivery.AttemptCount > 1 {
		var retryID pgtype.UUID
		err := tx.QueryRow(ctx, `select event_id from observability_journey_events where journey_id=$1 and name='webhook.delivery.retry_scheduled' and attributes->>'delivery_id'=$2 and (attributes->>'attempt_number')::integer=$3 order by occurred_at desc limit 1`, journeyID, id(delivery.ID).String(), delivery.AttemptCount-1).Scan(&retryID)
		if err == nil {
			parentID = id(retryID)
		} else if err != pgx.ErrNoRows {
			return webhooks.Claim{}, err
		}
	}
	return webhooks.Claim{TenantID: id(delivery.TenantID), EndpointID: id(delivery.EndpointID), EndpointRevisionID: id(delivery.EndpointRevisionID), DeliveryID: id(delivery.ID), EventID: id(delivery.EventID), AttemptNumber: int(delivery.AttemptCount), EventName: webhooks.EventName(eventName), APIVersion: int(apiVersion), OccurredAt: timestamp(occurredAt), Body: body, URLCiphertext: urlCiphertext, CurrentSecretCiphertext: currentSecret, PreviousSecretCiphertext: previousSecret, PreviousSecretExpiresAt: nullableTimestamp(previousExpires), LeaseToken: token, JourneyID: id(journeyID), QueuedJourneyEventID: id(delivery.QueuedJourneyEventID), AttemptParentJourneyEventID: parentID, ProducingTraceID: traceID.String, ProducingSpanID: spanID.String}, nil
}
