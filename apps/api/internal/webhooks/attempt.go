package webhooks

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"strconv"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"
)

func (d *Dispatcher) deliver(ctx context.Context, claim Claim) error {
	links := make([]trace.Link, 0, 1)
	if traceID, err := trace.TraceIDFromHex(claim.ProducingTraceID); err == nil {
		if spanID, spanErr := trace.SpanIDFromHex(claim.ProducingSpanID); spanErr == nil {
			links = append(links, trace.Link{SpanContext: trace.NewSpanContext(trace.SpanContextConfig{TraceID: traceID, SpanID: spanID, Remote: true})})
		}
	}
	ctx, span := otel.Tracer("github.com/q9labs/chalk/apps/api/internal/webhooks").Start(ctx, "webhook.delivery.attempt", trace.WithSpanKind(trace.SpanKindClient), trace.WithLinks(links...))
	defer span.End()
	span.SetAttributes(
		attribute.Int("webhook.attempt_number", claim.AttemptNumber),
		attribute.String("webhook.attempt_id", claim.AttemptID.String()),
		attribute.String("webhook.delivery_id", claim.DeliveryID.String()),
		attribute.String("webhook.event_id", claim.EventID.String()),
		attribute.String(journeySpanAttribute, claim.JourneyID.String()),
	)
	spanContext := span.SpanContext()
	if err := d.write(ctx, func() error {
		return d.repository.RecordAttemptTrace(ctx, claim, spanContext.TraceID().String(), spanContext.SpanID().String())
	}); err != nil {
		span.RecordError(err)
		span.SetStatus(codes.Error, "record attempt trace")
		return err
	}
	recordFirstAttemptLatency(ctx, claim, d.now())
	urlBytes, err := d.protector.Unprotect(URLScope(claim.TenantID, claim.EndpointID, claim.EndpointRevisionID), claim.URLCiphertext)
	if err != nil {
		recordCryptoFailure(ctx, "decrypt_url")
		return d.completeAttempt(ctx, span, claim, AttemptResult{Retryable: true, ErrorCode: "encryption_failed", FinishedAt: d.now()})
	}
	current, err := d.protector.Unprotect(SecretScope(claim.TenantID, claim.EndpointID), claim.CurrentSecretCiphertext)
	if err != nil {
		recordCryptoFailure(ctx, "decrypt_current_secret")
		return d.completeAttempt(ctx, span, claim, AttemptResult{Retryable: true, ErrorCode: "encryption_failed", FinishedAt: d.now()})
	}
	secrets := [][]byte{current}
	if len(claim.PreviousSecretCiphertext) > 0 && claim.PreviousSecretExpiresAt != nil && d.now().Before(*claim.PreviousSecretExpiresAt) {
		previous, decryptErr := d.protector.Unprotect(SecretScope(claim.TenantID, claim.EndpointID), claim.PreviousSecretCiphertext)
		if decryptErr != nil {
			recordCryptoFailure(ctx, "decrypt_previous_secret")
			return d.completeAttempt(ctx, span, claim, AttemptResult{Retryable: true, ErrorCode: "encryption_failed", FinishedAt: d.now()})
		}
		secrets = append(secrets, previous)
	}
	timestamp, signature := SignatureHeader(claim.EventID.String(), d.now(), claim.Body, secrets...)
	response, deliveryErr := d.client.Deliver(ctx, DeliveryRequest{URL: string(urlBytes), EventID: claim.EventID.String(), Timestamp: timestamp, Signature: signature, Body: claim.Body})
	result := AttemptResult{Success: deliveryErr == nil, HTTPStatus: response.Status, Latency: response.Latency, RetryAfter: response.RetryAfter, FinishedAt: d.now()}
	if deliveryErr != nil {
		var classified DeliveryError
		if errors.As(deliveryErr, &classified) {
			result.Retryable = classified.Retryable
			result.ErrorCode = classified.Code
		} else {
			result.Retryable = true
			result.ErrorCode = "network_failed"
		}
	}
	return d.completeAttempt(ctx, span, claim, result)
}

// write runs one of a delivery's database writes when fewer than DefaultDeliveryWrites are running.
func (d *Dispatcher) write(ctx context.Context, run func() error) error {
	select {
	case d.writes <- struct{}{}:
		defer func() { <-d.writes }()
		return run()
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (d *Dispatcher) completeAttempt(ctx context.Context, span trace.Span, claim Claim, result AttemptResult) error {
	if err := d.write(ctx, func() error { return d.repository.Complete(ctx, claim, result) }); err != nil {
		d.logger.WarnContext(ctx, "webhook delivery completion failed", "journey_id", claim.JourneyID.String(), "event_id", claim.EventID.String(), "delivery_id", claim.DeliveryID.String(), "attempt_id", claim.AttemptID.String(), "attempt_number", claim.AttemptNumber, "error_code", boundedErrorCode(result.ErrorCode), "error", err)
		span.RecordError(err)
		span.SetStatus(codes.Error, "complete delivery")
		return err
	}
	recordAttemptMetrics(ctx, claim, result)
	d.logger.InfoContext(ctx, "webhook delivery attempt completed", "journey_id", claim.JourneyID.String(), "event_id", claim.EventID.String(), "delivery_id", claim.DeliveryID.String(), "attempt_id", claim.AttemptID.String(), "attempt_number", claim.AttemptNumber, "event_name", boundedMetricEventName(claim.EventName), "api_version", boundedMetricAPIVersion(claim.APIVersion), "outcome", attemptMetricOutcome(result), "error_code", boundedErrorCode(result.ErrorCode), "http_status_class", statusClassMetric(result.HTTPStatus))
	span.SetAttributes(attribute.String("webhook.outcome", attemptMetricOutcome(result)), attribute.String("webhook.error_code", boundedErrorCode(result.ErrorCode)), attribute.String("http.response.status_class", statusClassMetric(result.HTTPStatus)))
	if !result.Success {
		span.SetStatus(codes.Error, boundedErrorCode(result.ErrorCode))
	}
	return nil
}

var retryOffsets = []time.Duration{0, 30 * time.Second, 2 * time.Minute, 10 * time.Minute, 30 * time.Minute, 2 * time.Hour, 6 * time.Hour, 12 * time.Hour, 24 * time.Hour, 48 * time.Hour, 72 * time.Hour}

func NextAttemptAt(deliveryID utilities.ID, occurredAt, finishedAt time.Time, nextAttemptNumber int, retryAfter time.Duration) *time.Time {
	if nextAttemptNumber < 2 || nextAttemptNumber > len(retryOffsets) {
		return nil
	}
	deadline := occurredAt.Add(retryOffsets[nextAttemptNumber-1])
	jitterWindow := retryOffsets[nextAttemptNumber-1] / 10
	if jitterWindow > 0 {
		digest := sha256.Sum256([]byte(deliveryID.String() + ":" + strconv.Itoa(nextAttemptNumber)))
		jitter := time.Duration(binary.BigEndian.Uint64(digest[:8]) % (uint64(jitterWindow) + 1))
		deadline = deadline.Add(-jitter)
	}
	minimum := finishedAt.Add(15 * time.Second)
	if deadline.Before(minimum) {
		deadline = minimum
	}
	if retryAfter > 0 {
		retryDeadline := finishedAt.Add(retryAfter)
		if retryDeadline.After(deadline) {
			deadline = retryDeadline
		}
	}
	horizon := occurredAt.Add(72 * time.Hour)
	if deadline.After(horizon) {
		return nil
	}
	return &deadline
}
