package webhooks

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/utilities"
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
