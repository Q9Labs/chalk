package postgres_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

const capturePlanWakeLatency = 200 * time.Millisecond

// Every table GetRecordingCapturePlanSource reads wakes a wait on commit, whichever service writes it.
func TestCapturePlanWakeDeliversEverySourceTableCommit(t *testing.T) {
	pool, wake, keys := capturePlanWakeFixture(t)
	signal, unsubscribe := wake.Subscribe(keys.episode, keys.recording)
	defer unsubscribe()
	other, unsubscribeOther := wake.Subscribe(newCapturePlanWakeID(t))
	defer unsubscribeOther()
	// Each write is one transaction; $1 is the Recording. The participant is fixed so later rows can reference it.
	participant := newCapturePlanWakeID(t)
	writes := []struct {
		writer     string
		statements []string
	}{
		{"api", []string{`update recording_pipelines set updated_at = now() where recording_id = $1`}},
		{"api", []string{`update recording_reservations set updated_at = now() where recording_id = $1`}},
		{"api", []string{`update recording_jobs set updated_at = now() where recording_id = $1`}},
		{"api", []string{`insert into recording_capture_retired_publications (tenant_id, episode_id, publication_id)
			select tenant_id, episode_id, 'retired-publication' from recordings where id = $1`}},
		{"sync", []string{`insert into sync_episode_control (tenant_id, space_id, episode_id, folded_state, state_schema_version, state_digest, snapshot_bytes)
			select tenant_id, space_id, episode_id, '{}', 1, sha256('control'::bytea), 2 from recordings where id = $1`}},
		{"sync", []string{`update sync_episode_control set control_revision = control_revision + 1
			where episode_id = (select episode_id from recordings where id = $1)`}},
		{"sync", []string{`insert into provider_operation_observations (tenant_id, episode_id, incarnation, sequence, publications, observation_fingerprint)
			select tenant_id, episode_id, 1, 1, '[]', sha256('observation'::bytea) from recordings where id = $1`}},
		{"sync", []string{
			`select set_config('chalk.entry_writer', '1', true) where $1::uuid is not null`,
			`insert into participants (id, tenant_id, space_id, episode_id, capabilities, generation, status, role)
				select '` + participant.String() + `', tenant_id, space_id, episode_id, '{publishAudio}', 1, 'active', 'collaborator' from recordings where id = $1`,
		}},
		{"sync", []string{`insert into sync_media_pauses (tenant_id, space_id, episode_id, participant_id, participant_generation, source, publication_id)
			select tenant_id, space_id, episode_id, '` + participant.String() + `', 1, 'microphone', 'paused-publication' from recordings where id = $1`}},
		{"sync", []string{
			`insert into sync_external_operations (tenant_id, space_id, episode_id, external_operation_id, request_key, request_fingerprint, operation_name, recording_id, payload, status, completed_at)
				select tenant_id, space_id, episode_id, id, 'fence-' || id::text, sha256('fence'::bytea), 'stop_recording', id, '{}', 'applied', now() from recordings where id = $1`,
			`insert into sync_publication_fences (tenant_id, space_id, episode_id, participant_id, participant_generation, source, external_operation_id, expires_at)
				select tenant_id, space_id, episode_id, '` + participant.String() + `', 1, 'microphone', id, now() + interval '1 minute' from recordings where id = $1`,
		}},
	}
	for _, write := range writes {
		drainCapturePlanWake(signal)
		committed := commitCapturePlanWrite(t, pool, keys.recording, write.statements)
		select {
		case <-signal:
			if elapsed := time.Since(committed); elapsed > capturePlanWakeLatency {
				t.Errorf("%s write woke the wait after %v\n%s", write.writer, elapsed, write.statements)
			}
		case <-time.After(capturePlanWakeLatency):
			t.Errorf("%s write never woke the wait\n%s", write.writer, write.statements)
		}
	}
	select {
	case <-other:
		t.Fatal("a commit for one Episode woke a wait for another")
	default:
	}
}

// Concurrent waits share the one LISTEN connection; a dropped connection wakes them all and comes back.
func TestCapturePlanWakeSharesOneConnectionAndRecovers(t *testing.T) {
	pool, wake, _ := capturePlanWakeFixture(t)
	signals := make([]<-chan struct{}, 50)
	for i := range signals {
		signal, unsubscribe := wake.Subscribe(newCapturePlanWakeID(t))
		defer unsubscribe()
		signals[i] = signal
	}
	listeners := listeningBackends(t, pool)
	if len(listeners) != 1 {
		t.Fatalf("50 waits opened %d LISTEN connections, want 1", len(listeners))
	}
	if _, err := pool.Exec(t.Context(), `select pg_terminate_backend($1)`, listeners[0]); err != nil {
		t.Fatal(err)
	}
	for i, signal := range signals {
		select {
		case <-signal:
		case <-time.After(time.Second):
			t.Fatalf("wait %d slept through the lost connection", i)
		}
	}
	waitForCapturePlanWake(t, wake, 5*time.Second)
	if got := listeningBackends(t, pool); len(got) != 1 || got[0] == listeners[0] {
		t.Fatalf("wake must redial exactly one new LISTEN connection: %v (old %d)", got, listeners[0])
	}
}

// A plan wait on the real wake reconciles once while idle and again promptly when Sync commits a change.
func TestCapturePlanWaitSleepsUntilACommit(t *testing.T) {
	pool, wake, keys := capturePlanWakeFixture(t)
	repository := &capturePlanReconcileCounter{}
	service := captureplan.NewService(repository, wake)
	input := capturePlanWaitInput(t, keys, 2*time.Second)
	if _, err := service.Wait(t.Context(), input); !errors.Is(err, captureplan.ErrWaitTimeout) {
		t.Fatal(err)
	}
	if got := repository.reconciles.Load(); got != 1 {
		t.Fatalf("an idle 2 s wait reconciled %d times, want 1 (master: 21)", got)
	}

	repository.reconciles.Store(0)
	done := make(chan error, 1)
	go func() {
		_, err := service.Wait(t.Context(), capturePlanWaitInput(t, keys, 10*time.Second))
		done <- err
	}()
	for repository.reconciles.Load() == 0 {
		time.Sleep(time.Millisecond)
	}
	repository.found.Store(true)
	committed := time.Now()
	if _, err := pool.Exec(t.Context(), `insert into provider_operation_observations (tenant_id, episode_id, incarnation, sequence, publications, observation_fingerprint)
		select tenant_id, episode_id, 1, 2, '[]', sha256('later observation'::bytea) from recordings where id = $1`, keys.recording.Bytes()); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if !errors.Is(err, captureplan.ErrPlanAuthorityMismatch) {
			t.Fatalf("woken wait must return its reconcile's answer: %v", err)
		}
		if elapsed := time.Since(committed); elapsed > capturePlanWakeLatency {
			t.Fatalf("commit reached the wait after %v", elapsed)
		}
	case <-time.After(time.Second):
		t.Fatal("commit never reached the wait")
	}
}

type capturePlanWakeKeys struct{ episode, recording utilities.ID }

func capturePlanWakeFixture(t *testing.T) (*pgxpool.Pool, *postgres.CapturePlanWake, capturePlanWakeKeys) {
	t.Helper()
	tx, fixture := newAllocationCleanupFixture(t, false, "capture")
	var episodeBytes [16]byte
	if err := tx.QueryRow(t.Context(), `select episode_id from recordings where id = $1`, fixture.recordingID.Bytes()).Scan(&episodeBytes); err != nil {
		t.Fatal(err)
	}
	episode := utilities.IDFromBytes(episodeBytes)
	if err := tx.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
	databaseURL := os.Getenv(config.DatabaseURL)
	if databaseURL == "" {
		databaseURL = config.DefaultDatabaseURL
	}
	pool, err := pgxpool.New(t.Context(), databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool, runCapturePlanWake(t, pool), capturePlanWakeKeys{episode: episode, recording: fixture.recordingID}
}

// runCapturePlanWake returns a wake that listens until the test ends.
func runCapturePlanWake(t *testing.T, pool *pgxpool.Pool) *postgres.CapturePlanWake {
	t.Helper()
	wake := postgres.NewCapturePlanWake(pool, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ctx, cancel := context.WithCancel(context.Background())
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		wake.Run(ctx)
	}()
	t.Cleanup(func() {
		cancel()
		<-stopped
	})
	waitForCapturePlanWake(t, wake, 5*time.Second)
	return wake
}

func waitForCapturePlanWake(t *testing.T, wake *postgres.CapturePlanWake, limit time.Duration) {
	t.Helper()
	deadline := time.Now().Add(limit)
	for !wake.Listening() {
		if time.Now().After(deadline) {
			t.Fatal("capture plan wake never started listening")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func listeningBackends(t *testing.T, pool *pgxpool.Pool) []int32 {
	t.Helper()
	rows, err := pool.Query(t.Context(), `select pid from pg_stat_activity
		where datname = current_database() and query = 'listen `+postgres.CapturePlanWakeChannel+`'`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var pids []int32
	for rows.Next() {
		var pid int32
		if err := rows.Scan(&pid); err != nil {
			t.Fatal(err)
		}
		pids = append(pids, pid)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return pids
}

// commitCapturePlanWrite runs statements in one transaction and returns when it committed.
func commitCapturePlanWrite(t *testing.T, pool *pgxpool.Pool, recording utilities.ID, statements []string) time.Time {
	t.Helper()
	tx, err := pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	for _, statement := range statements {
		if _, err := tx.Exec(t.Context(), statement, recording.Bytes()); err != nil {
			t.Fatalf("%v\n%s", err, statement)
		}
	}
	committed := time.Now()
	if err := tx.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
	return committed
}

func drainCapturePlanWake(signal <-chan struct{}) {
	select {
	case <-signal:
	default:
	}
}

func newCapturePlanWakeID(t *testing.T) utilities.ID {
	t.Helper()
	id, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	return id
}

type capturePlanReconcileCounter struct {
	captureplan.Repository
	reconciles atomic.Int64
	found      atomic.Bool
}

func (r *capturePlanReconcileCounter) Reconcile(context.Context, captureplan.WaitInput) (captureplan.Plan, error) {
	r.reconciles.Add(1)
	if r.found.Load() {
		return captureplan.Plan{}, captureplan.ErrPlanAuthorityMismatch
	}
	return captureplan.Plan{}, captureplan.ErrNoChange
}

func capturePlanWaitInput(t *testing.T, keys capturePlanWakeKeys, maxWait time.Duration) captureplan.WaitInput {
	t.Helper()
	return captureplan.WaitInput{
		PlanHandle: captureplan.PlanHandle(newCapturePlanWakeID(t).String()), TenantID: newCapturePlanWakeID(t), SpaceID: newCapturePlanWakeID(t),
		EpisodeID: keys.episode, RecordingID: keys.recording, JobID: newCapturePlanWakeID(t), AttemptCount: 1, FencingGeneration: 1,
		CaptureEpoch: 1, EnvelopeDigest: append(make([]byte, 31), 1), LeaseOwner: "worker", LeaseToken: "token",
		LeaseExpiresAt: time.Now().Add(time.Minute), AfterRevision: 1, MaxWait: maxWait,
	}
}
