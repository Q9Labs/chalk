package postgres_test

import (
	"context"
	"errors"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// statementLog records each statement a pool sends, begin and rollback included.
type statementLog struct {
	mu   sync.Mutex
	sent []string
}

func (l *statementLog) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.sent = append(l.sent, data.SQL)
	return ctx
}

func (l *statementLog) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

func loggedPool(t *testing.T, pool *pgxpool.Pool) (*pgxpool.Pool, *statementLog) {
	t.Helper()
	log := &statementLog{}
	cfg := pool.Config()
	cfg.ConnConfig.Tracer = log
	logged, err := pgxpool.NewWithConfig(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(logged.Close)
	return logged, log
}

func recorderAsks(t *testing.T, recorder string, request utilities.ID) recordingpipeline.ClaimInput {
	t.Helper()
	return recordingpipeline.ClaimInput{
		ClaimRequestID: request, Kind: recordingpipeline.JobKindCapture, Owner: recorder, ManagedWorker: true,
		LeaseToken: newCaptureRetryID(t).String(), LeaseFor: time.Minute, SupportsCompletionOnly: true,
	}
}

func wantSameLease(t *testing.T, when string, got, want recordingpipeline.Job, err error) {
	t.Helper()
	if err != nil {
		t.Fatalf("%s: %v", when, err)
	}
	if got.ID != want.ID || got.AttemptCount != want.AttemptCount || got.Authority.LeaseToken != want.Authority.LeaseToken ||
		!got.Authority.LeaseExpiresAt.Equal(want.Authority.LeaseExpiresAt) || !slices.Equal(got.Authority.EnvelopeDigest, want.Authority.EnvelopeDigest) {
		t.Fatalf("%s: job %s with lease %s until %s, want job %s with lease %s until %s", when,
			got.ID, got.Authority.LeaseToken, got.Authority.LeaseExpiresAt, want.ID, want.Authority.LeaseToken, want.Authority.LeaseExpiresAt)
	}
}

// Idle recorders ask about six times a second and almost always find nothing, so each statement here is about
// half a million trips to the database a day.
func TestAnIdleRecordersClaimSendsSevenStatements(t *testing.T) {
	server := newCallServer(t, 1)
	pool, log := loggedPool(t, server.pool)
	repository := waitingRepository(t, pool).WithColocatedCapture(time.Duration(colocatedTestGrace) * time.Second)
	if job, err := repository.Claim(t.Context(), recorderAsks(t, server.recorder, newCaptureRetryID(t))); !errors.Is(err, recordingpipeline.ErrJobNotFound) {
		t.Fatalf("an empty queue gave job %s (%v)", job.ID, err)
	}
	if len(log.sent) != 7 {
		t.Fatalf("an empty claim sent %d statements, want 7:\n%q", len(log.sent), log.sent)
	}
}

func TestARepeatedClaimKeepsItsJobAndLease(t *testing.T) {
	server := newCallServer(t, 2)
	server.start(t, true)
	server.start(t, true)
	request := newCaptureRetryID(t)
	first, err := server.repository.Claim(t.Context(), recorderAsks(t, server.recorder, request))
	if err != nil {
		t.Fatal(err)
	}
	again, err := server.repository.Claim(t.Context(), recorderAsks(t, server.recorder, request))
	wantSameLease(t, "the same request again", again, first, err)

	if job, err := server.repository.Claim(t.Context(), recorderAsks(t, "another-recorder", request)); !errors.Is(err, recordingpipeline.ErrClaimConflict) {
		t.Fatalf("another recorder with the same request got job %s (%v), want a conflict", job.ID, err)
	}

	runWaitingSQL(t, server.pool, `update recording_colocated_capture_workers set admission_open = false`)
	again, err = server.repository.Claim(t.Context(), recorderAsks(t, server.recorder, request))
	wantSameLease(t, "the same request after the recorder was closed to new work", again, first, err)
	if job, err := server.repository.Claim(t.Context(), recorderAsks(t, server.recorder, newCaptureRetryID(t))); !errors.Is(err, recordingpipeline.ErrJobNotFound) {
		t.Fatalf("a closed recorder's new request got job %s (%v), want nothing", job.ID, err)
	}
}

func TestCopiesOfOneClaimAtTheSameMomentTakeOneJob(t *testing.T) {
	const copies = 8
	server := newCallServer(t, copies)
	for range copies {
		server.start(t, true)
	}
	request := newCaptureRetryID(t)
	jobs, errs := make([]recordingpipeline.Job, copies), make([]error, copies)
	var inputs [copies]recordingpipeline.ClaimInput
	for i := range inputs {
		inputs[i] = recorderAsks(t, server.recorder, request)
	}
	start := make(chan struct{})
	var asking sync.WaitGroup
	for i := range copies {
		asking.Go(func() {
			<-start
			jobs[i], errs[i] = server.repository.Claim(t.Context(), inputs[i])
		})
	}
	close(start)
	asking.Wait()
	for i := range copies {
		wantSameLease(t, "a copy sent at the same moment", jobs[i], jobs[0], errs[i])
	}
	var leased int
	if err := server.pool.QueryRow(t.Context(), `select count(*) from recording_jobs where lease_token is not null`).Scan(&leased); err != nil {
		t.Fatal(err)
	}
	if leased != 1 {
		t.Fatalf("%d copies of one request leased %d jobs, want 1", copies, leased)
	}
}
