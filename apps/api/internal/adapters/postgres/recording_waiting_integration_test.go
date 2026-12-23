package postgres_test

import (
	"errors"
	"fmt"
	"os"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/recorderfleet"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/recordingpresentation"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

// waitingClass is one running class that asked for its recording.
type waitingClass struct{ tenant, space, episode, recording utilities.ID }

func waitingRepository(t *testing.T, pool *pgxpool.Pool) postgres.RecordingPipelineRepository {
	t.Helper()
	profile, err := recordingpresentation.NewComposite720PProfile()
	if err != nil {
		t.Fatal(err)
	}
	repository, err := postgres.NewRecordingPipelineRepositoryWithQueriesAndTransactor(sqlc.New(pool), pool, nil).WithRecordingPresentationProfile(profile)
	if err != nil {
		t.Fatal(err)
	}
	return repository
}

func runWaitingSQL(t *testing.T, pool *pgxpool.Pool, statement string, args ...any) {
	t.Helper()
	if _, err := pool.Exec(t.Context(), statement, args...); err != nil {
		t.Fatalf("%v\n%s", err, statement)
	}
}

// startClass opens an automatically recorded class in which somebody already has a microphone on.
func startClass(t *testing.T, pool *pgxpool.Pool, tenant utilities.ID, index int) waitingClass {
	t.Helper()
	class := waitingClass{tenant: tenant, space: newCaptureRetryID(t), episode: newCaptureRetryID(t), recording: newCaptureRetryID(t)}
	participant := newCaptureRetryID(t)
	runWaitingSQL(t, pool, `insert into spaces(id, name, tenant_id, slug, media_plane) values ($1, 'waiting class', $2, $3, 'chalk_sfu')`, class.space.Bytes(), tenant.Bytes(), "waiting-"+strconv.Itoa(index))
	runWaitingSQL(t, pool, `insert into episodes(id, status, space_id, tenant_id, config_snapshot) values ($1, 'active', $2, $3, '{"roles":{"collaborator":["publishAudio","publishVideo","subscribe"]},"admission_policy":{"mode":"open"},"default_episode_duration_seconds":86400,"maximum_episode_duration_seconds":86400,"linger_window_seconds":0,"media_plane_binding":{"provider":"chalk_sfu","node":"waiting-node","generation":1},"artifact_policy":{"schema_version":"episode_config.v2","recording":{"mode":"automatic","profile":"composite_720p_v1","retention_seconds":86400},"transcription":{"mode":"on_demand","retention_seconds":0,"source_window_seconds":86400,"provider_policy_version":"fixture"}}}'::jsonb)`, class.episode.Bytes(), class.space.Bytes(), tenant.Bytes())
	runWaitingSQL(t, pool, `insert into sync_episode_control(tenant_id, space_id, episode_id, folded_state, state_schema_version, state_digest, snapshot_bytes)
		values ($1, $2, $3, '{"status":"active","participants":[]}', 1, decode(repeat('00', 32), 'hex'), 37)`, tenant.Bytes(), class.space.Bytes(), class.episode.Bytes())
	runWaitingSQL(t, pool, `insert into participants(id, tenant_id, space_id, episode_id, generation, status, role, capabilities, joined_at)
		values ($1, $2, $3, $4, 1, 'active', 'collaborator', '{publishAudio,subscribe}', now())`, participant.Bytes(), tenant.Bytes(), class.space.Bytes(), class.episode.Bytes())
	runWaitingSQL(t, pool, `insert into sync_publication_grant_reservations(tenant_id, space_id, episode_id, reservation_id, operation_id,
			participant_id, participant_generation, source, status, expires_at, completed_at, control_revision)
		values ($1, $2, $3, gen_random_uuid(), 'grant_' || replace(gen_random_uuid()::text, '-', ''), $4, 1, 'microphone', 'confirmed',
			now() + interval '5 minutes', now(), nextval('sync_source_control_revisions'))`, tenant.Bytes(), class.space.Bytes(), class.episode.Bytes(), participant.Bytes())
	return class
}

// askForRecording is what Sync reserves for every class: ten seats and the whole input bitrate.
func (class waitingClass) askForRecording(t *testing.T, repository postgres.RecordingPipelineRepository, length time.Duration) error {
	reservation, err := utilities.NewID()
	if err != nil {
		return err
	}
	_, err = repository.Reserve(t.Context(), recordingpipeline.ReservationInput{
		ID: reservation, TenantID: class.tenant, SpaceID: class.space, EpisodeID: class.episode, RecordingID: class.recording,
		IdempotencyKey: "start-" + class.recording.String(), ParticipantCount: recordingpipeline.MaximumEpisodeParticipants,
		PolicySnapshotVersion: recordingpipeline.SupportedPolicySnapshotVersion, MaxDuration: length, InputBitrateBPS: recordingpipeline.MaximumInputBitrateBPS,
	}, newCaptureRetryID(t))
	return err
}

func newWaitingTenant(t *testing.T, pool *pgxpool.Pool) utilities.ID {
	t.Helper()
	tenant := newCaptureRetryID(t)
	runWaitingSQL(t, pool, `insert into tenants(id, name) values ($1, 'waiting classes')`, tenant.Bytes())
	return tenant
}

// passTime moves everything the database dates into the past, as if the classes had been running that long.
func passTime(t *testing.T, pool *pgxpool.Pool, elapsed time.Duration) {
	t.Helper()
	runWaitingSQL(t, pool, `update recording_jobs set created_at = created_at - $1::interval`, elapsed.String())
	runWaitingSQL(t, pool, `update recording_reservations set created_at = created_at - $1::interval, ends_at = ends_at - $1::interval`, elapsed.String())
	runWaitingSQL(t, pool, `update sync_publication_grant_reservations set created_at = created_at - $1::interval, completed_at = completed_at - $1::interval`, elapsed.String())
}

func claimNext(t *testing.T, repository postgres.RecordingPipelineRepository, recorder string) (recordingpipeline.Job, error) {
	t.Helper()
	return repository.Claim(t.Context(), recordingpipeline.ClaimInput{
		ClaimRequestID: newCaptureRetryID(t), Kind: recordingpipeline.JobKindCapture, Owner: recorder,
		LeaseToken: newCaptureRetryID(t).String(), LeaseFor: time.Hour, SupportsCompletionOnly: true,
	})
}

// leaveRecorder ends the recorder's hold on a claimed capture, for good when the class is over.
func leaveRecorder(t *testing.T, pool *pgxpool.Pool, repository postgres.RecordingPipelineRepository, job recordingpipeline.Job, over bool) {
	t.Helper()
	var digest []byte
	if err := pool.QueryRow(t.Context(), `select envelope_digest from recording_job_attempt_authorities where job_id = $1 and attempt_count = $2`, job.ID.Bytes(), job.AttemptCount).Scan(&digest); err != nil {
		t.Fatal(err)
	}
	if _, err := repository.Fail(t.Context(), recordingpipeline.FailureInput{
		LeaseInput: recordingpipeline.LeaseInput{JobID: job.ID, LeaseToken: *job.LeaseToken, LeaseOwner: *job.LeaseOwner,
			FencingGeneration: job.FencingGeneration, AttemptCount: job.AttemptCount, CaptureEpoch: job.CaptureEpoch, EnvelopeDigest: digest},
		AvailableAt: time.Now().Add(-time.Second), Terminal: over, ErrorCode: "capture_attempt_failed", ErrorDetail: "stage=capture outcome=failed",
	}); err != nil {
		t.Fatal(err)
	}
}

func maintain(t *testing.T, repository postgres.RecordingPipelineRepository) (recovered []recordingpipeline.Job, expired []recordingpipeline.Reservation) {
	t.Helper()
	recovered, err := repository.RecoverExpired(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if expired, err = repository.ExpireReservations(t.Context(), time.Now()); err != nil {
		t.Fatal(err)
	}
	return recovered, expired
}

// In the week to 23 December 2026 up to 23 classes wanted a recording at the same moment and 59 were refused. A class
// that asks while every recorder is busy waits its turn instead.
func TestEveryClassWaitsForARecorderInsteadOfBeingRefused(t *testing.T) {
	const classes, recorders = 25, 12
	pool := stoppedCompletionPool(t)
	repository, tenant := waitingRepository(t, pool), newWaitingTenant(t, pool)
	asked := make([]waitingClass, classes)
	for i := range asked {
		asked[i] = startClass(t, pool, tenant, i)
	}

	answers := make(chan error, classes)
	for _, class := range asked {
		go func() { answers <- class.askForRecording(t, repository, 2*time.Hour) }()
	}
	refused := 0
	for range asked {
		if err := <-answers; errors.Is(err, recordingpipeline.ErrRecordingCapacityUnavailable) {
			refused++
		} else if err != nil {
			t.Fatal(err)
		}
	}
	if refused != 0 {
		t.Fatalf("%d of %d classes that asked at the same moment were refused their recording", refused, classes)
	}

	queue := waitingQueue(t, pool)
	running := make([]recordingpipeline.Job, 0, recorders)
	take := func(recorder string) {
		t.Helper()
		job, err := claimNext(t, repository, recorder)
		if err != nil {
			t.Fatalf("%s found no class although %d wait: %v", recorder, len(queue), err)
		}
		if job.RecordingID != queue[0] || job.AttemptCount != 1 {
			t.Fatalf("%s took recording %s on attempt %d, but %s has waited longest", recorder, job.RecordingID, job.AttemptCount, queue[0])
		}
		running, queue = append(running, job), queue[1:]
	}
	for i := range recorders {
		take(fmt.Sprintf("recorder-%d", i))
	}

	// The other 13 wait 90 minutes of a two hour class, far past every retry and every attempt limit.
	passTime(t, pool, 90*time.Minute)
	if recovered, expired := maintain(t, repository); len(recovered) != 0 || len(expired) != 0 {
		t.Fatalf("waiting while the class runs lost %d jobs and %d reservations", len(recovered), len(expired))
	}
	if waiting := waitingQueue(t, pool); !slices.Equal(waiting, queue) {
		t.Fatalf("%d classes wait after 90 minutes, want the same %d in the same order", len(waiting), len(queue))
	}

	// The fleet is asked for a machine per class; how many it may open is its own setting.
	demand, err := postgres.NewRecordingFleetAuthorityRepository(sqlc.New(pool)).GetDemand(t.Context(), recorderfleet.PoolKey{Environment: "production", Role: workeridentity.RoleCapture}, time.Now())
	if err != nil || demand.Validate() != nil || demand.DesiredNodes != classes || demand.QueuedJobs != classes-recorders {
		t.Fatalf("the fleet sees %+v (%v), want %d classes of which %d wait", demand, err, classes, classes-recorders)
	}

	for len(queue) > 0 {
		ended := running[0]
		running = running[1:]
		leaveRecorder(t, pool, repository, ended, true)
		take(*ended.LeaseOwner)
	}
	if _, err := claimNext(t, repository, "idle-recorder"); !errors.Is(err, recordingpipeline.ErrJobNotFound) {
		t.Fatalf("every class has its recorder, yet one more was handed out: %v", err)
	}
	var episodes, participants int
	if err := pool.QueryRow(t.Context(), `select reserved_episodes, reserved_participants from recording_capacity where id = 1`).Scan(&episodes, &participants); err != nil || episodes != recorders || participants != recorders*recordingpipeline.MaximumEpisodeParticipants {
		t.Fatalf("%d recordings of %d participants are still counted (%v), want the %d that run", episodes, participants, err, recorders)
	}
}

// A class whose recorder died is losing minutes and has waited longest, so it goes ahead of younger classes.
func TestAClassThatLostItsRecorderIsNextInLine(t *testing.T) {
	pool := stoppedCompletionPool(t)
	repository, tenant := waitingRepository(t, pool), newWaitingTenant(t, pool)
	for i := range 6 {
		if err := startClass(t, pool, tenant, i).askForRecording(t, repository, time.Hour); err != nil {
			t.Fatal(err)
		}
	}
	first, err := claimNext(t, repository, "recorder-that-dies")
	if err != nil {
		t.Fatal(err)
	}
	leaveRecorder(t, pool, repository, first, false)
	next, err := claimNext(t, repository, "recorder-that-frees-up")
	if err != nil || next.RecordingID != first.RecordingID || next.AttemptCount != 2 {
		t.Fatalf("the next recorder took %s (attempt %d, %v), want the interrupted class %s", next.RecordingID, next.AttemptCount, err, first.RecordingID)
	}
}

// Losing a class because no recorder came is a loss of Chalk's own, and the Recording says so.
func TestAClassThatEndedWhileItWaitedSaysNoRecorderWasFree(t *testing.T) {
	// The stop is 16 minutes old, so a capture it left unfinished would page as recording-finish.
	const stop = `update recording_pipelines set stop_operation_id = gen_random_uuid(), stop_requested_at = now() - interval '16 minutes' where recording_id = $1`
	unfinished, err := os.ReadFile("../../../../../infrastructure/observability/production-alerts/recording-finish.sql")
	if err != nil {
		t.Fatal(err)
	}
	const end = `update episodes set status = 'ended', ended_at = now() where id = (select episode_id from recordings where id = $1)`
	const refuse = `update sync_publication_grant_reservations set status = 'failed', failure_code = 'provider_failed', control_revision = null
		where episode_id = (select episode_id from recordings where id = $1)`
	for _, scenario := range []struct {
		name       string
		mode       string
		published  bool
		statements []string
		want       string
	}{
		{name: "the class ended", mode: "automatic", published: true, statements: []string{end, stop}, want: "no_recorder_free"},
		{name: "the class ended and nobody told the recording", mode: "automatic", published: true, statements: []string{end}, want: "no_recorder_free"},
		{name: "the class outlived the longest recording", mode: "manual", published: true, statements: []string{`update recording_reservations set ends_at = now() - interval '1 second' where recording_id = $1`}, want: "no_recorder_free"},
		{name: "nobody had anything on", mode: "automatic", statements: []string{end, stop}, want: "nothing_to_record"},
		{name: "the only microphone was refused, so no recorder was asked for", mode: "automatic", published: true, statements: []string{refuse, end, stop}, want: "capture_stopped_before_completion"},
		{name: "a recorder had taken it", mode: "automatic", published: true, statements: []string{`update recording_jobs set attempt_count = 1 where recording_id = $1 and kind = 'capture'`, end, stop}, want: "capture_stopped_before_completion"},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			tx, f := unclaimedCapture(t)
			setRecordingMode(t, tx, f.recordingID, scenario.mode)
			withdrawPublications(t, tx, f.recordingID)
			if scenario.published {
				publishInRecordingEpisode(t, tx, f.recordingID)
			}
			reserved := func() (count int) {
				t.Helper()
				if err := tx.QueryRow(t.Context(), `select reserved_episodes from recording_capacity where id = 1`).Scan(&count); err != nil {
					t.Fatal(err)
				}
				return count
			}
			paging := func() (count int) {
				t.Helper()
				if err := tx.QueryRow(t.Context(), string(unfinished)).Scan(&count); err != nil {
					t.Fatal(err)
				}
				return count
			}
			before, quiet := reserved(), paging()
			holdCapacity(t, tx)
			for _, statement := range append([]string{`update recordings set status = 'pending' where id = $1`}, scenario.statements...) {
				execCleanupFixture(t, tx, statement, f.recordingID.Bytes())
			}

			if stopped := slices.Contains(scenario.statements, stop); stopped != (paging() == quiet+1) {
				t.Fatalf("recording-finish counts %d before the clean-up, want the stopped capture on top of %d", paging(), quiet)
			}

			maintain(t, transactionalPipelineRepository(tx))
			if after := paging(); after != quiet {
				t.Fatalf("recording-finish still pages for %d captures after the class ended, want %d", after, quiet)
			}

			if code, message := publicRecordingFailure(t, tx, f.recordingID); code != scenario.want ||
				(code == "no_recorder_free") != (message == "The call ended before a recorder was free, so nothing was recorded.") {
				t.Fatalf("the API says %q %q, want %q", code, message, scenario.want)
			}
			if facts := readRecordingFacts(t, tx, f.recordingID); facts.status != "failed" || facts.failureCode == nil || *facts.failureCode != scenario.want {
				t.Fatalf("recording says %+v, want failed as %s", facts, scenario.want)
			}
			if after := reserved(); after != before {
				t.Fatalf("%d recordings are still counted, want %d", after, before)
			}
		})
	}
}

// A Tenant's daily recording minutes pay for what was recorded, so waiting for a recorder spends none of them.
func TestWaitingSpendsNoDailyRecordingMinutes(t *testing.T) {
	pool := stoppedCompletionPool(t)
	tenant := newWaitingTenant(t, pool)
	class := startClass(t, pool, tenant, 0)
	if err := class.askForRecording(t, waitingRepository(t, pool), 2*time.Hour); err != nil {
		t.Fatal(err)
	}
	day := time.Now().UTC().Truncate(24 * time.Hour)
	noon := day.Add(12 * time.Hour)
	runWaitingSQL(t, pool, `update recording_reservations set starts_at = $1::timestamptz - interval '45 minutes', ends_at = $1::timestamptz + interval '1 hour' where recording_id = $2`, noon, class.recording.Bytes())
	recorded := func(what string, want time.Duration) {
		t.Helper()
		usage, err := sqlc.New(pool).GetTenantRecordingUsage(t.Context(), sqlc.GetTenantRecordingUsageParams{
			TenantID:   pgtype.UUID{Bytes: tenant.Bytes(), Valid: true},
			ObservedAt: pgtype.Timestamptz{Time: noon, Valid: true},
			DayStart:   pgtype.Timestamptz{Time: day, Valid: true},
		})
		if err != nil || usage.ActiveCount != 1 || usage.RecordingSeconds != want.Seconds() {
			t.Fatalf("%s: %+v (%v), want one live recording and %s recorded", what, usage, err, want)
		}
	}
	recorded("45 minutes of waiting", 0)
	runWaitingSQL(t, pool, `update recording_pipelines set capture_ready_at = $1::timestamptz - interval '10 minutes' where recording_id = $2`, noon, class.recording.Bytes())
	recorded("a recorder took it 10 minutes ago", 10*time.Minute)
}

// waitingQueue lists the recordings no recorder has taken yet, the one that asked first in front.
func waitingQueue(t *testing.T, pool *pgxpool.Pool) []utilities.ID {
	t.Helper()
	rows, err := pool.Query(t.Context(), `select jobs.recording_id from recording_jobs jobs
		join recording_reservations reservations on reservations.recording_id = jobs.recording_id and reservations.state = 'reserved'
		where jobs.kind = 'capture' and jobs.state = 'pending' order by jobs.created_at, jobs.id`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var queue []utilities.ID
	for rows.Next() {
		var recording [16]byte
		if err := rows.Scan(&recording); err != nil {
			t.Fatal(err)
		}
		queue = append(queue, utilities.IDFromBytes(recording))
	}
	if rows.Err() != nil {
		t.Fatal(rows.Err())
	}
	return queue
}
