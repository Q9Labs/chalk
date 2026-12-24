package postgres_test

import (
	"context"
	"encoding/base64"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// A recorder asks for the plan for as long as it records. The answer it already has opens no transaction,
// and a mute, an unmute or a lost lease committed before the call always changes the answer.
func TestCapturePlanAnswersAnUnchangedPlanWithoutATransaction(t *testing.T) {
	pool, input, participant, publication := capturePlanReadFixture(t)
	transactor := &countingTransactor{pool: pool}
	repository := postgres.NewRecordingCapturePlanRepositoryWithQueriesAndTransactor(sqlc.New(pool), transactor, nil)
	expect := func(step string, revision captureplane.PlanRevision, tracks int, transactions int64) {
		t.Helper()
		before := transactor.begins.Load()
		plan, err := repository.Reconcile(t.Context(), input)
		if err != nil {
			t.Fatalf("%s: %v", step, err)
		}
		if plan.Revision() != revision || len(plan.Tracks()) != tracks || transactor.begins.Load()-before != transactions {
			t.Fatalf("%s: revision %d with %d tracks in %d transactions, want revision %d with %d tracks in %d",
				step, plan.Revision(), len(plan.Tracks()), transactor.begins.Load()-before, revision, tracks, transactions)
		}
	}
	write := func(statement string, arguments ...any) {
		t.Helper()
		if _, err := pool.Exec(t.Context(), statement, append([]any{input.RecordingID.Bytes()}, arguments...)...); err != nil {
			t.Fatal(err)
		}
	}

	expect("first plan", 1, 1, 1)
	expect("unchanged", 1, 1, 0)
	write(`insert into sync_media_pauses (tenant_id, space_id, episode_id, participant_id, participant_generation, source, publication_id)
		select tenant_id, space_id, episode_id, $2, 1, 'microphone', $3 from recordings where id = $1`, participant.Bytes(), publication)
	expect("muted", 2, 0, 1)
	expect("still muted", 2, 0, 0)
	write(`delete from sync_media_pauses where episode_id = (select episode_id from recordings where id = $1)`)
	expect("unmuted", 3, 1, 1)
	// The call server reports the same microphone again: the recorder's plan stands.
	write(`insert into provider_operation_observations (tenant_id, episode_id, incarnation, sequence, publications, observation_fingerprint)
		select tenant_id, episode_id, incarnation, sequence + 1, publications, sha256('again'::bytea) from provider_operation_observations
		where episode_id = (select episode_id from recordings where id = $1)`)
	expect("reported again", 3, 1, 0)

	waiting := input
	waiting.AfterRevision = 3
	before := transactor.begins.Load()
	if _, err := repository.Reconcile(t.Context(), waiting); !errors.Is(err, captureplan.ErrNoChange) || transactor.begins.Load() != before {
		t.Fatalf("a wait for the next plan got %v in %d transactions, want no change in none", err, transactor.begins.Load()-before)
	}
	waiting.AfterRevision = 4
	if _, err := repository.Reconcile(t.Context(), waiting); !errors.Is(err, captureplan.ErrStalePlan) {
		t.Fatalf("a wait past the newest plan got %v, want a stale plan", err)
	}

	write(`update recording_jobs set lease_expires_at = now() - interval '1 second' where recording_id = $1`)
	if _, err := repository.Reconcile(t.Context(), input); !errors.Is(err, captureplan.ErrPlanAuthorityMismatch) {
		t.Fatalf("a recorder whose lease ended got %v, want an authority mismatch", err)
	}
}

// A changed plan is stored only while its recorder holds the job. Here another worker takes the job over while the plan
// waits for it, so the first recorder gets no plan and none is stored for it.
func TestCapturePlanIsNotStoredForALeaseTakenOverMeanwhile(t *testing.T) {
	pool, input, _, _ := capturePlanReadFixture(t)
	takeover, err := pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = takeover.Rollback(context.Background()) }()
	if _, err := takeover.Exec(t.Context(), `update recording_jobs set lease_token = 'another-worker' where id = $1`, input.JobID.Bytes()); err != nil {
		t.Fatal(err)
	}
	answered := make(chan error, 1)
	go func() {
		_, err := postgres.NewRecordingCapturePlanRepositoryWithQueriesAndTransactor(sqlc.New(pool), pool, nil).Reconcile(t.Context(), input)
		answered <- err
	}()
	select {
	case err := <-answered:
		t.Fatalf("the first plan did not wait for the job another worker is taking over: %v", err)
	case <-time.After(300 * time.Millisecond):
	}
	if err := takeover.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := <-answered; !errors.Is(err, captureplan.ErrPlanAuthorityMismatch) {
		t.Fatalf("a recorder whose job was taken over got %v, want an authority mismatch", err)
	}
	var stored int
	if err := pool.QueryRow(t.Context(), `select count(*) from recording_capture_plans where job_id = $1`, input.JobID.Bytes()).Scan(&stored); err != nil || stored != 0 {
		t.Fatalf("%d plans stored for a lost lease, want none: %v", stored, err)
	}
}

type countingTransactor struct {
	pool   *pgxpool.Pool
	begins atomic.Int64
}

func (c *countingTransactor) BeginTx(ctx context.Context, options pgx.TxOptions) (pgx.Tx, error) {
	c.begins.Add(1)
	return c.pool.BeginTx(ctx, options)
}

// capturePlanReadFixture commits a leased capture of an Episode with one Participant whose microphone is on.
func capturePlanReadFixture(t *testing.T) (*pgxpool.Pool, captureplan.WaitInput, utilities.ID, string) {
	t.Helper()
	tx, fixture := newAllocationCleanupFixture(t, false, "capture")
	defer func() { _ = tx.Rollback(context.Background()) }()
	var tenant, space, episode [16]byte
	if err := tx.QueryRow(t.Context(), `select tenant_id, space_id, episode_id from recordings where id = $1`, fixture.recordingID.Bytes()).Scan(&tenant, &space, &episode); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().UTC().Add(time.Hour).Truncate(time.Microsecond)
	job := recordingpipeline.Job{
		ID: fixture.jobID, TenantID: utilities.IDFromBytes(tenant), EpisodeID: utilities.IDFromBytes(episode), RecordingID: fixture.recordingID,
		Kind: recordingpipeline.JobKindCapture, AttemptCount: 2, FencingGeneration: 2, CaptureEpoch: 1,
	}
	authority, err := recordingpipeline.NewRecorderJobAuthority(job, recordingpipeline.ClaimFacts{
		SpaceID: utilities.IDFromBytes(space), PolicySnapshotVersion: recordingpipeline.SupportedPolicySnapshotVersion,
		HardDeadline: deadline, CaptureEpoch: 1,
	}, newCapturePlanWakeID(t), time.Now())
	if err != nil {
		t.Fatal(err)
	}
	// The fixture's own authority has no real envelope and is append-only, so the plan belongs to a second attempt.
	execCleanupFixture(t, tx, `update recording_jobs set attempt_count = 2, fencing_generation = 2 where id = $1`, fixture.jobID.Bytes())
	execCleanupFixture(t, tx, `insert into recording_job_attempt_authorities (job_id, attempt_count, fencing_generation, capture_epoch, claim_request_id, kind,
			lease_owner, lease_token, lease_expires_at, envelope_bytes, envelope_digest)
		select id, 2, 2, 1, gen_random_uuid(), kind, lease_owner, lease_token, lease_expires_at, $2, $3 from recording_jobs where id = $1`,
		fixture.jobID.Bytes(), authority.EnvelopeBytes, authority.EnvelopeDigest)
	execCleanupFixture(t, tx, `update recording_reservations set ends_at = $2 where recording_id = $1`, fixture.recordingID.Bytes(), deadline)

	participant := newCapturePlanWakeID(t)
	publication := "chalk_pub_v1." + base64.RawURLEncoding.EncodeToString([]byte(`{"c":"publisher","m":"0","t":"microphone","g":1}`))
	execCleanupFixture(t, tx, `insert into participants (id, tenant_id, space_id, episode_id, capabilities, generation, status, role)
		select $2, tenant_id, space_id, episode_id, '{publishAudio}', 1, 'active', 'collaborator' from recordings where id = $1`,
		fixture.recordingID.Bytes(), participant.Bytes())
	execCleanupFixture(t, tx, `insert into sync_episode_control (tenant_id, space_id, episode_id, control_revision, folded_state, state_schema_version, state_digest, snapshot_bytes)
		select tenant_id, space_id, episode_id, 1, jsonb_build_object('control_revision', 1, 'status', 'active', 'participants',
			jsonb_build_array(jsonb_build_object('participant_id', $2::uuid::text, 'display_name', 'Teacher', 'admission_revision', 1))), 1, sha256('control'::bytea), 2
		from recordings where id = $1`, fixture.recordingID.Bytes(), participant.Bytes())
	execCleanupFixture(t, tx, `insert into provider_operation_observations (tenant_id, episode_id, incarnation, sequence, publications, observation_fingerprint)
		select tenant_id, episode_id, 1, 1, jsonb_build_array(jsonb_build_object('participant_id', $2::uuid::text, 'source', 'microphone',
			'enabled', true, 'publication_id', $3::text)), sha256('observation'::bytea) from recordings where id = $1`,
		fixture.recordingID.Bytes(), participant.Bytes(), publication)
	if err := tx.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
	pool, err := pgxpool.New(t.Context(), tx.Conn().Config().ConnString())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		// The fixture is committed. Its leased job would be recovered by whichever test reconciles expired leases next,
		// and its reservation counted by whichever test measures fleet demand next.
		for _, statement := range []string{
			`update recording_jobs set state = 'cancelled', lease_owner = null, lease_token = null, lease_expires_at = null, terminal_at = now() where recording_id = $1`,
			`update recording_reservations set state = 'released' where recording_id = $1`,
		} {
			if _, err := pool.Exec(context.Background(), statement, fixture.recordingID.Bytes()); err != nil {
				t.Errorf("retire the committed capture: %v", err)
			}
		}
		pool.Close()
	})
	return pool, captureplan.NewWaitInput(captureplan.PlanAuthority{
		PlanHandle: captureplan.PlanHandle(authority.Envelope.PlanHandle), TenantID: job.TenantID, SpaceID: utilities.IDFromBytes(space),
		EpisodeID: job.EpisodeID, RecordingID: job.RecordingID, JobID: job.ID, AttemptCount: 2, FencingGeneration: 2,
		CaptureEpoch: 1, EnvelopeDigest: authority.EnvelopeDigest,
	}, captureplan.WorkerLease{Owner: fixture.leaseOwner, Token: fixture.leaseToken, ExpiresAt: deadline}, 0, time.Second), participant, publication
}
