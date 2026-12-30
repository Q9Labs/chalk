package postgres_test

import (
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/recorderfleet"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

const anyMachine = "fleet-machine"

// callServer is one call server with a recorder beside it, and classes that Sync starts on it.
type callServer struct {
	pool       *pgxpool.Pool
	tenant     utilities.ID
	repository postgres.RecordingPipelineRepository
	fleet      postgres.RecordingFleetAuthorityRepository
	recorder   string
	classes    int
	machines   int // how many fleet machines record a class
}

func newCallServer(t *testing.T, slots int) *callServer {
	t.Helper()
	pool := stoppedCompletionPool(t)
	grace := time.Duration(colocatedTestGrace) * time.Second
	server := &callServer{
		pool: pool, tenant: newWaitingTenant(t, pool),
		repository: waitingRepository(t, pool).WithColocatedCapture(grace),
		fleet:      postgres.NewRecordingFleetAuthorityRepository(sqlc.New(pool)).WithColocatedCapture(grace),
		recorder:   workeridentity.ColocatedWorkerID(colocatedTestEnvironment, "waiting-node").String(),
	}
	if err := server.fleet.EnsureColocatedCaptureWorkers(t.Context(), colocatedTestEnvironment, []string{"waiting-node"}); err != nil {
		t.Fatal(err)
	}
	runWaitingSQL(t, pool, `update recording_colocated_capture_workers set ready = true, admission_open = true, ready_capacity = $1, observed_at = now()`, slots)
	return server
}

// start opens a class through the real reservation. Without media nobody has a microphone, camera or screen on yet.
func (s *callServer) start(t *testing.T, media bool) waitingClass {
	t.Helper()
	class := startClass(t, s.pool, s.tenant, s.classes)
	s.classes++
	if !media {
		runWaitingSQL(t, s.pool, `delete from sync_publication_grant_reservations where episode_id = $1`, class.episode.Bytes())
	}
	if err := class.askForRecording(t, s.repository, 2*time.Hour); err != nil {
		t.Fatal(err)
	}
	return class
}

func (s *callServer) publish(t *testing.T, class waitingClass) {
	t.Helper()
	runWaitingSQL(t, s.pool, `insert into sync_publication_grant_reservations(tenant_id, space_id, episode_id, reservation_id, operation_id,
			participant_id, participant_generation, source, status, expires_at, completed_at, control_revision)
		select tenant_id, space_id, episode_id, gen_random_uuid(), 'grant_' || replace(gen_random_uuid()::text, '-', ''), id, generation, 'microphone', 'confirmed',
			now() + interval '5 minutes', now(), nextval('sync_source_control_revisions') from participants where episode_id = $1`, class.episode.Bytes())
}

func (s *callServer) wantDemand(t *testing.T, when string, want int) {
	t.Helper()
	demand, err := s.fleet.GetDemand(t.Context(), recorderfleet.PoolKey{Environment: colocatedTestEnvironment, Role: workeridentity.RoleCapture}, time.Now())
	if err != nil || demand.QueuedJobs != want || demand.DesiredNodes != want+s.machines {
		t.Fatalf("%s: the fleet is asked for %d machines and %d classes wait for one (%v), want %d and %d", when, demand.DesiredNodes, demand.QueuedJobs, err, want+s.machines, want)
	}
}

func (s *callServer) wantTakes(t *testing.T, when, recorder string, class waitingClass) {
	t.Helper()
	job, err := claimNext(t, s.repository, recorder)
	if err != nil || job.RecordingID != class.recording {
		t.Fatalf("%s: %s took recording %s (%v), want %s", when, recorder, job.RecordingID, err, class.recording)
	}
	if recorder == anyMachine {
		s.machines++
	}
}

func (s *callServer) wantFindsNothing(t *testing.T, when, recorder string) {
	t.Helper()
	if job, err := claimNext(t, s.repository, recorder); !errors.Is(err, recordingpipeline.ErrJobNotFound) {
		t.Fatalf("%s: %s took recording %s (%v), want nothing", when, recorder, job.RecordingID, err)
	}
}

func TestAClassGoesToTheFreeRecorderOnItsCallServer(t *testing.T) {
	server := newCallServer(t, 2)
	class := server.start(t, true)
	server.wantFindsNothing(t, "the call server has room", anyMachine)
	server.wantDemand(t, "the call server has room", 0)
	server.wantTakes(t, "the call server has room", server.recorder, class)
	server.wantDemand(t, "the call server records it", 0)
}

// Automatic classes wait minutes for their first microphone, and no machine is needed meanwhile.
func TestAClassWithNothingOnKeepsItsPlaceOnTheCallServer(t *testing.T) {
	server := newCallServer(t, 2)
	class := server.start(t, false)
	passTime(t, server.pool, 15*time.Minute)
	server.wantDemand(t, "15 minutes without media", 0)
	server.publish(t, class)
	server.wantFindsNothing(t, "the first microphone just came on", anyMachine)
	server.wantDemand(t, "the first microphone just came on", 0)
	server.wantTakes(t, "the first microphone just came on", server.recorder, class)
}

func TestAFullCallServerSendsTheNextClassToTheFleetAtOnce(t *testing.T) {
	server := newCallServer(t, 2)
	for range 2 {
		server.wantTakes(t, "the call server has room", server.recorder, server.start(t, true))
	}
	class := server.start(t, true)
	server.wantDemand(t, "both slots are taken", 1)
	server.wantTakes(t, "both slots are taken", anyMachine, class)
}

func TestACallServerHoldsNoMoreClassesThanItHasFreeSlots(t *testing.T) {
	server := newCallServer(t, 2)
	first, second, third := server.start(t, false), server.start(t, true), server.start(t, true)
	server.wantDemand(t, "three classes wait for two slots", 1)
	server.wantTakes(t, "three classes wait for two slots", anyMachine, third)
	server.wantFindsNothing(t, "the first two are the call server's", anyMachine)

	server.wantTakes(t, "a slot is free", server.recorder, second)
	server.wantDemand(t, "one slot left for the class with nothing on", 0)
	server.publish(t, first)
	server.wantFindsNothing(t, "the last slot is free", anyMachine)
	server.wantTakes(t, "the last slot is free", server.recorder, first)
}

func TestTheFleetTakesAClassTheCallServerLeavesFor20Seconds(t *testing.T) {
	server := newCallServer(t, 1)
	class := server.start(t, false)
	passTime(t, server.pool, 15*time.Minute)
	server.publish(t, class)
	passTime(t, server.pool, 15*time.Second)
	server.wantFindsNothing(t, "15 seconds after the first microphone", anyMachine)
	next := server.start(t, true)
	server.wantDemand(t, "15 seconds after the first microphone", 1)
	server.wantTakes(t, "the only slot is held", anyMachine, next)

	passTime(t, server.pool, 6*time.Second)
	server.wantDemand(t, "21 seconds after the first microphone", 1)
	server.wantTakes(t, "21 seconds after the first microphone", anyMachine, class)
}

func TestTheFleetTakesTheClassesOfACallServerGoneQuiet(t *testing.T) {
	server := newCallServer(t, 2)
	class := server.start(t, true)
	server.start(t, false)
	runWaitingSQL(t, server.pool, `update recording_colocated_capture_workers set observed_at = now() - interval '36 seconds'`)
	server.wantDemand(t, "36 seconds without a word", 2)
	server.wantTakes(t, "36 seconds without a word", anyMachine, class)
}

// A class that ended before anyone turned anything on has nothing left to record, so its slot goes to the next class.
func TestAStoppedClassHoldsNoSlot(t *testing.T) {
	server := newCallServer(t, 1)
	ended := server.start(t, false)
	runWaitingSQL(t, server.pool, `update recording_pipelines set stop_operation_id = gen_random_uuid(), stop_requested_at = now() where recording_id = $1`, ended.recording.Bytes())
	next := server.start(t, true)
	server.wantFindsNothing(t, "the only class that can record is the call server's", anyMachine)
	server.wantDemand(t, "the only class that can record is the call server's", 0)
	server.wantTakes(t, "the slot is free", server.recorder, next)
}

// A class whose recorder stores nothing tries once every five minutes. Meanwhile its slot goes to the next class, and no
// machine is asked for either of them.
func TestAClassThatRetriesSlowlyHoldsNoSlot(t *testing.T) {
	server := newCallServer(t, 1)
	slow := server.start(t, true)
	runWaitingSQL(t, server.pool, `update recording_jobs set attempt_count = attempt_limit, available_at = now() + interval '5 minutes' where recording_id = $1`, slow.recording.Bytes())
	runWaitingSQL(t, server.pool, `update recording_pipelines set state = 'retryable_failure' where recording_id = $1`, slow.recording.Bytes())
	next := server.start(t, true)
	server.wantDemand(t, "one class rests between two attempts and one waits for the free slot", 0)
	server.wantFindsNothing(t, "the slot is free for the next class", anyMachine)
	server.wantTakes(t, "the slot is free", server.recorder, next)
	server.wantDemand(t, "the only slot is taken and the resting class is minutes from its next attempt", 0)

	runWaitingSQL(t, server.pool, `update recording_jobs set available_at = now() where recording_id = $1`, slow.recording.Bytes())
	server.wantDemand(t, "the only slot is taken and the next attempt is due", 1)
	server.wantTakes(t, "the only slot is taken and the next attempt is due", anyMachine, slow)
}

// The recorder failed before the stop and stored nothing since, so only an earlier epoch has a key. What is stored is
// still finished on the call server, so that class takes the free slot and the next one goes to the fleet at once.
func TestAStoppedClassWithStoredMediaKeepsItsSlot(t *testing.T) {
	server := newCallServer(t, 1)
	ended := server.start(t, true)
	server.wantTakes(t, "the call server has room", server.recorder, ended)
	storeAnEarlierPiece(t, server.pool, ended)
	runWaitingSQL(t, server.pool, `update recording_jobs set state = 'pending', lease_owner = null, lease_token = null, lease_expires_at = null, available_at = now() where recording_id = $1`, ended.recording.Bytes())
	runWaitingSQL(t, server.pool, `update recording_pipelines set state = 'retryable_failure', capture_epoch = 2, capture_ready_at = now(), stop_operation_id = gen_random_uuid(), stop_requested_at = now() where recording_id = $1`, ended.recording.Bytes())
	next := server.start(t, true)
	server.wantDemand(t, "the free slot is for the stopped class", 1)
	server.wantTakes(t, "the free slot is for the stopped class", anyMachine, next)
	server.wantTakes(t, "the stopped class is finished", server.recorder, ended)
}

// storeAnEarlierPiece leaves what the first epoch of a class stores: its key, one piece of sound and where its picture starts.
func storeAnEarlierPiece(t *testing.T, pool *pgxpool.Pool, class waitingClass) {
	t.Helper()
	for _, statement := range []string{
		`insert into sync_external_operations(tenant_id, space_id, episode_id, external_operation_id, request_key, request_fingerprint, operation_name, recording_id, payload, status, completed_at, journey_id, parent_journey_event_id)
			select tenant_id, space_id, episode_id, gen_random_uuid(), 'earlier-' || id::text, decode(repeat('00', 32), 'hex'), 'start_recording', id, '{}', 'applied', now(), id, id from recordings where id = $1`,
		`insert into sync_recordings(tenant_id, space_id, episode_id, recording_id, status, generation, start_external_operation_id)
			select tenant_id, space_id, episode_id, recording_id, 'recording', 1, external_operation_id from sync_external_operations where recording_id = $1`,
		`insert into recording_data_keys(recording_id, capture_epoch, tenant_id, episode_id, job_id, attempt_count, fencing_generation, key_handle, environment, envelope_digest, encryption_context_digest, ciphertext_blob)
			select recording_id, 1, tenant_id, episode_id, id, attempt_count, fencing_generation, gen_random_uuid(), 'test', decode(repeat('00', 32), 'hex'), decode(repeat('00', 32), 'hex'), 'key' from recording_jobs where recording_id = $1`,
		`insert into recording_bundles(id, tenant_id, recording_id, capture_job_id, sequence_number, fencing_generation, object_key, content_type, codec, byte_size, checksum, monotonic_start_millis, monotonic_end_millis, media_start_millis, media_end_millis)
			select gen_random_uuid(), tenant_id, recording_id, id, 0, fencing_generation, 'earlier/' || id::text, 'application/octet-stream', 'opus', 1, decode(repeat('00', 32), 'hex'), 0, 1000, 0, 1000 from recording_jobs where recording_id = $1`,
		`insert into recording_presentation_sources(presentation_handle, tenant_id, space_id, episode_id, recording_id, capture_epoch, capture_ready_at, episode_control_start_revision, episode_control_events, episode_control_end_revision, participant_facts, chat_start_sequence, initial_chat_messages, whiteboard_start_revision, whiteboard_events, whiteboard_end_revision, capture_plan_start_revision)
			select presentation_handle, tenant_id, space_id, episode_id, recording_id, 1, now(), 0, '[]', 0, '[]', 0, '[]', 0, '[]', 0, 0 from recording_presentation_baselines where recording_id = $1`,
	} {
		runWaitingSQL(t, pool, statement, class.recording.Bytes())
	}
}

// A Tenant asks this to learn why its Recording has not started, so a call server's free places must not read as a full pool.
func TestCapturePoolCountsTheRecordersBesideTheCallServers(t *testing.T) {
	server := newCallServer(t, 2)
	want := func(when string, slots int) {
		t.Helper()
		pool, err := recordingpipeline.NewService(server.repository).GetCapturePool(t.Context(), server.tenant)
		if err != nil || pool.SlotsTotal != slots || (pool.ObservedAt == nil) != (slots == 0) {
			t.Fatalf("%s: %d slots observed at %v (%v), want %d", when, pool.SlotsTotal, pool.ObservedAt, err, slots)
		}
	}
	runWaitingSQL(t, server.pool, `delete from recording_pool_health where role = 'capture'`)
	want("only the recorder beside a call server", 2)
	runWaitingSQL(t, server.pool, `insert into recording_pool_health (role, admission_open, ready_capacity, reason, observed_at) values ('capture', true, 3, 'ready', now())`)
	want("a recorder pool as well", 5)
	runWaitingSQL(t, server.pool, `delete from recording_pool_health where role = 'capture'`)
	runWaitingSQL(t, server.pool, `update recording_colocated_capture_workers set observed_at = now() - interval '3 minutes'`)
	want("a recorder that went silent", 0)
}
