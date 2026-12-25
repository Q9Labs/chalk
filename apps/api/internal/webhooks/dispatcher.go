package webhooks

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"io"
	"log/slog"
	"strconv"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"
)

const (
	DefaultDispatchBatch = 20
	// DefaultDispatchSlots bounds the deliveries one dispatcher has in flight. An endpoint holds at most 4 of them, so
	// it takes 50 endpoints that hang at the same time to fill it.
	DefaultDispatchSlots = 200
	// DefaultDeliveryWrites bounds the database writes the deliveries in flight run at the same time. The dispatcher
	// shares its connection pool with API requests, and 200 deliveries would otherwise take every connection.
	DefaultDeliveryWrites = 3
	DefaultLeaseDuration  = 30 * time.Second
	// DefaultShutdownGrace is how long deliveries in flight may finish after Run is told to stop. The API is down while
	// it waits, so it covers a receiver that answers and not one that hangs. A delivery cut off here is retried when its
	// lease expires.
	DefaultShutdownGrace = 5 * time.Second
	journeySpanAttribute = "chalk.journey.id"
)

type Claim struct {
	TenantID, EndpointID, EndpointRevisionID, DeliveryID, EventID    utilities.ID
	AttemptID                                                        utilities.ID
	AttemptNumber                                                    int
	EventName                                                        EventName
	APIVersion                                                       int
	OccurredAt                                                       time.Time
	Body                                                             []byte
	URLCiphertext, CurrentSecretCiphertext, PreviousSecretCiphertext []byte
	PreviousSecretExpiresAt                                          *time.Time
	LeaseToken                                                       utilities.ID
	JourneyID, QueuedJourneyEventID, AttemptJourneyEventID           utilities.ID
	AttemptParentJourneyEventID                                      utilities.ID
	ProducingTraceID, ProducingSpanID                                string
}
type AttemptResult struct {
	Success    bool
	Retryable  bool
	HTTPStatus int
	ErrorCode  string
	Latency    time.Duration
	RetryAfter time.Duration
	FinishedAt time.Time
}
type DispatchRepository interface {
	RecoverExpired(context.Context) (int64, error)
	// Claim leases up to the given number of due deliveries. Fewer means nothing else can be claimed now. Claims
	// returned with an error are leased and must still be delivered.
	Claim(context.Context, string, int, time.Duration) ([]Claim, error)
	RecordAttemptTrace(context.Context, Claim, string, string) error
	Complete(context.Context, Claim, AttemptResult) error
	Cleanup(context.Context) error
}

type DispatchHealthRepository interface {
	Health(context.Context) (HealthSnapshot, error)
}

type DeliverySender interface {
	Deliver(context.Context, DeliveryRequest) (DeliveryResponse, error)
}

type Dispatcher struct {
	repository         DispatchRepository
	protector          SecretProtector
	client             DeliverySender
	logger             *slog.Logger
	owner              string
	batch              int
	slots              int
	writes             chan struct{}
	poll               time.Duration
	cleanupEvery       time.Duration
	shutdownGrace      time.Duration
	now                func() time.Time
	startedAt          time.Time
	lastCleanupSuccess time.Time
}

func NewDispatcher(repository DispatchRepository, protector SecretProtector, client DeliverySender, owner string, logger *slog.Logger) *Dispatcher {
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return &Dispatcher{repository: repository, protector: protector, client: client, owner: owner, logger: logger, batch: DefaultDispatchBatch, slots: DefaultDispatchSlots, writes: make(chan struct{}, DefaultDeliveryWrites), poll: time.Second, cleanupEvery: time.Hour, shutdownGrace: DefaultShutdownGrace, now: time.Now}
}

// Run delivers until ctx ends, then waits up to the shutdown grace for the deliveries in flight. It claims again when a
// delivery finishes, so a freed slot is refilled at once and a receiver that hangs holds only its own slots. When a
// claim finds nothing more, the next one waits for a delivery to finish or for the poll.
func (d *Dispatcher) Run(ctx context.Context) error {
	if d.repository == nil || d.protector == nil || d.client == nil {
		return errors.New("webhook dispatcher is not configured")
	}
	d.startedAt = d.now()
	ticker := time.NewTicker(d.poll)
	defer ticker.Stop()
	d.runCleanup(ctx)
	cleanup := time.NewTicker(d.cleanupEvery)
	defer cleanup.Stop()
	health := time.NewTicker(30 * time.Second)
	defer health.Stop()
	d.recordHealth(ctx)

	deliveries, abandonDeliveries := context.WithCancel(context.WithoutCancel(ctx))
	defer abandonDeliveries()
	finished := make(chan struct{}, d.slots)
	inFlight := 0
	d.recoverExpired(ctx)
	for {
		inFlight += d.fillSlots(ctx, deliveries, d.slots-inFlight, finished)
		select {
		case <-ctx.Done():
			grace := time.AfterFunc(d.shutdownGrace, abandonDeliveries)
			defer grace.Stop()
			for ; inFlight > 0; inFlight-- {
				<-finished
			}
			return nil
		case <-finished:
			inFlight--
			// Deliveries that finished during the last claim share the next one.
			for len(finished) > 0 {
				<-finished
				inFlight--
			}
		case <-ticker.C:
			d.recoverExpired(ctx)
		case <-cleanup.C:
			d.runCleanup(ctx)
		case <-health.C:
			d.recordHealth(ctx)
		}
	}
}

func (d *Dispatcher) recoverExpired(ctx context.Context) {
	recovered, err := d.repository.RecoverExpired(ctx)
	if err != nil {
		d.logCycleError(ctx, err)
		return
	}
	recordLeaseRecoveries(ctx, recovered)
}

// fillSlots claims and starts deliveries until the free slots are taken or nothing more can be claimed. It returns how
// many it started. Each sends on finished when it ends.
func (d *Dispatcher) fillSlots(ctx, deliveries context.Context, free int, finished chan<- struct{}) int {
	started := 0
	for started < free && ctx.Err() == nil {
		want := min(d.batch, free-started)
		// Taken before the claim, so it is never later than the lease in the database.
		leaseEnds := time.Now().Add(DefaultLeaseDuration)
		claims, err := d.repository.Claim(ctx, d.owner, want, DefaultLeaseDuration)
		if err != nil {
			d.logCycleError(ctx, err)
		}
		for _, claim := range claims {
			go func() {
				defer func() { finished <- struct{}{} }()
				// Past its lease another dispatcher may retry the delivery, so this attempt stops there.
				leased, release := context.WithDeadline(deliveries, leaseEnds)
				defer release()
				if err := d.deliver(leased, claim); err != nil {
					d.logCycleError(leased, err)
				}
			}()
		}
		started += len(claims)
		if err != nil || len(claims) < want {
			break
		}
	}
	return started
}

func (d *Dispatcher) logCycleError(ctx context.Context, err error) {
	if !errors.Is(err, context.Canceled) {
		d.logger.ErrorContext(ctx, "webhook dispatcher cycle failed", "error", err)
	}
}

func (d *Dispatcher) runCleanup(ctx context.Context) {
	if err := d.repository.Cleanup(ctx); err != nil {
		recordCleanupRun(ctx, "failed")
		d.logger.ErrorContext(ctx, "webhook dispatcher cleanup failed", "error", err)
		return
	}
	recordCleanupRun(ctx, "succeeded")
	d.lastCleanupSuccess = d.now()
}

func (d *Dispatcher) recordHealth(ctx context.Context) {
	repository, ok := d.repository.(DispatchHealthRepository)
	if !ok {
		return
	}
	health, err := repository.Health(ctx)
	if err != nil {
		d.logger.ErrorContext(ctx, "webhook dispatcher health query failed", "error", err)
		return
	}
	lastCleanupReference := d.lastCleanupSuccess
	if lastCleanupReference.IsZero() {
		lastCleanupReference = d.startedAt
	}
	if !lastCleanupReference.IsZero() {
		health.CleanupLastSuccessAge = d.now().Sub(lastCleanupReference)
		if health.CleanupLastSuccessAge < 0 {
			health.CleanupLastSuccessAge = 0
		}
	}
	RecordHealthMetrics(ctx, health)
}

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
