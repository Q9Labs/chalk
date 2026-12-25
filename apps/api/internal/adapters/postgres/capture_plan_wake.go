package postgres

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// CapturePlanWakeChannel carries an Episode or Recording ID after a commit changes a row a capture plan is built
// from. The triggers that send it live in migration 20261209130000.
const CapturePlanWakeChannel = "chalk_capture_plan"

// recordingJobWakeChannel carries a job's kind after a commit writes a pending recording job. Its trigger lives in
// migration 20261225060000.
const recordingJobWakeChannel = "chalk_recording_job"

const (
	pgBouncerPort            = 6432
	directPostgresPort       = 5432
	capturePlanWakeConnect   = 10 * time.Second
	capturePlanWakeProbe     = 5 * time.Second
	capturePlanWakeRetryBase = time.Second
	capturePlanWakeRetryMax  = 30 * time.Second
)

// CapturePlanWake holds one LISTEN connection per API process and fans each notification out to the plan waits of
// that Episode or Recording, so concurrent waits never open connections of their own. It implements captureplan.Wake.
// The same connection carries pending recording jobs to the claims waiting for one, as recordingpipeline.JobWake.
//
// LISTEN needs a session, and a transaction pooler such as PgBouncer hands the session to other clients between
// statements. The wake therefore dials Postgres directly: the pool's own settings, with PlanetScale's PgBouncer port
// 6432 swapped for the direct port 5432 (same host and credentials). It proves delivery before it reports
// Listening: a notification sent through the shared pool must arrive on the LISTEN connection. Until then, and
// whenever the connection drops, Listening is false and plan waits poll every 100 ms as before.
type CapturePlanWake struct {
	connect func(context.Context) (*pgx.Conn, error)
	notify  func(context.Context, string) error
	logger  *slog.Logger

	mu          sync.Mutex
	listening   bool
	subscribers map[string]map[chan struct{}]struct{}
}

func NewCapturePlanWake(pool *pgxpool.Pool, logger *slog.Logger) *CapturePlanWake {
	connConfig := directConnConfig(pool.Config().ConnConfig)
	return &CapturePlanWake{
		connect: func(ctx context.Context) (*pgx.Conn, error) { return pgx.ConnectConfig(ctx, connConfig) },
		notify: func(ctx context.Context, payload string) error {
			_, err := pool.Exec(ctx, "select pg_notify($1, $2)", CapturePlanWakeChannel, payload)
			return err
		},
		logger:      logger,
		subscribers: map[string]map[chan struct{}]struct{}{},
	}
}

// directConnConfig copies the pool's connection settings and moves every PgBouncer host to the direct port.
func directConnConfig(pooled *pgx.ConnConfig) *pgx.ConnConfig {
	direct := pooled.Copy()
	if direct.Port == pgBouncerPort {
		direct.Port = directPostgresPort
	}
	for _, fallback := range direct.Fallbacks {
		if fallback.Port == pgBouncerPort {
			fallback.Port = directPostgresPort
		}
	}
	return direct
}

func (w *CapturePlanWake) Subscribe(ids ...utilities.ID) (<-chan struct{}, func()) {
	keys := make([]string, 0, len(ids))
	for _, id := range ids {
		keys = append(keys, id.String())
	}
	return w.subscribe(keys...)
}

func (w *CapturePlanWake) SubscribeJobs(kind recordingpipeline.JobKind) (<-chan struct{}, func()) {
	return w.subscribe(recordingJobWakeKey(string(kind)))
}

func recordingJobWakeKey(kind string) string { return recordingJobWakeChannel + ":" + kind }

func (w *CapturePlanWake) subscribe(keys ...string) (<-chan struct{}, func()) {
	signal := make(chan struct{}, 1)
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, key := range keys {
		waiters := w.subscribers[key]
		if waiters == nil {
			waiters = map[chan struct{}]struct{}{}
			w.subscribers[key] = waiters
		}
		waiters[signal] = struct{}{}
	}
	return signal, func() {
		w.mu.Lock()
		defer w.mu.Unlock()
		for _, key := range keys {
			delete(w.subscribers[key], signal)
			if len(w.subscribers[key]) == 0 {
				delete(w.subscribers, key)
			}
		}
	}
}

func (w *CapturePlanWake) Listening() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.listening
}

// Run keeps the LISTEN connection up until ctx ends, redialing with backoff after every failure.
func (w *CapturePlanWake) Run(ctx context.Context) {
	retry := capturePlanWakeRetryBase
	for ctx.Err() == nil {
		listened, err := w.listen(ctx)
		w.setListening(false)
		if ctx.Err() != nil {
			return
		}
		if listened {
			retry = capturePlanWakeRetryBase
		}
		w.logger.Warn("capture plan wake is not listening; plan waits poll every 100 ms",
			"event", "capture_plan.wake_degraded", "error", err.Error(), "retry_ms", retry.Milliseconds())
		timer := time.NewTimer(retry)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		retry = min(retry*2, capturePlanWakeRetryMax)
	}
}

// listen returns when the connection fails. listened reports whether it got as far as delivering notifications.
func (w *CapturePlanWake) listen(ctx context.Context) (listened bool, err error) {
	connectCtx, cancel := context.WithTimeout(ctx, capturePlanWakeConnect)
	conn, err := w.connect(connectCtx)
	cancel()
	if err != nil {
		return false, fmt.Errorf("dial direct postgres: %w", err)
	}
	defer func() {
		closeCtx, cancel := context.WithTimeout(context.Background(), capturePlanWakeConnect)
		defer cancel()
		_ = conn.Close(closeCtx)
	}()
	for _, channel := range []string{recordingJobWakeChannel, CapturePlanWakeChannel} {
		if _, err := conn.Exec(ctx, "listen "+channel); err != nil {
			return false, fmt.Errorf("listen: %w", err)
		}
	}
	if err := w.probe(ctx, conn); err != nil {
		return false, err
	}
	// Anything committed while no connection listened is caught up now: every waiter reconciles once.
	w.setListening(true)
	w.logger.Info("capture plan wake listening", "event", "capture_plan.wake_listening", "port", conn.Config().Port)
	for {
		notification, err := conn.WaitForNotification(ctx)
		if err != nil {
			return true, fmt.Errorf("wait for notification: %w", err)
		}
		w.deliver(notification)
	}
}

func (w *CapturePlanWake) probe(ctx context.Context, conn *pgx.Conn) error {
	id, err := utilities.NewID()
	if err != nil {
		return err
	}
	probeCtx, cancel := context.WithTimeout(ctx, capturePlanWakeProbe)
	defer cancel()
	if err := w.notify(probeCtx, id.String()); err != nil {
		return fmt.Errorf("send delivery probe: %w", err)
	}
	for {
		notification, err := conn.WaitForNotification(probeCtx)
		if errors.Is(err, context.DeadlineExceeded) {
			return errors.New("delivery probe never arrived; the connection is probably pooled")
		}
		if err != nil {
			return fmt.Errorf("wait for delivery probe: %w", err)
		}
		if notification.Payload == id.String() {
			return nil
		}
		w.deliver(notification)
	}
}

func (w *CapturePlanWake) deliver(notification *pgconn.Notification) {
	key := notification.Payload
	if notification.Channel == recordingJobWakeChannel {
		key = recordingJobWakeKey(key)
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	for waiter := range w.subscribers[key] {
		signalWaiter(waiter)
	}
}

// setListening wakes every waiter when the state changes, so each one reconciles and picks its new wait interval.
func (w *CapturePlanWake) setListening(listening bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.listening == listening {
		return
	}
	w.listening = listening
	for _, waiters := range w.subscribers {
		for waiter := range waiters {
			signalWaiter(waiter)
		}
	}
}

func signalWaiter(waiter chan struct{}) {
	select {
	case waiter <- struct{}{}:
	default:
	}
}
