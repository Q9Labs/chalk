package postgres_test

import (
	"errors"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/recorderfleet"
	"github.com/q9labs/chalk/apps/api/internal/recorderfleetauthority"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

// recorderProcesses is one colocated worker whose recorder processes come and go, with one class to record.
type recorderProcesses struct {
	colocatedScenario
	repository postgres.RecordingPipelineRepository
	service    recordingpipeline.Service
	workerID   utilities.ID
}

func newRecorderProcesses(t *testing.T) recorderProcesses {
	t.Helper()
	s := newColocatedScenario(t)
	// The fixture's own attempt has a stand-in for an envelope, which a real claim refuses to follow.
	s.setBinding(t, `delete from recording_job_attempt_authorities where job_id=$1`, s.fixture.jobID.Bytes())
	repository := postgres.NewRecordingPipelineRepositoryWithQueriesAndTransactor(s.queries, captureRetryTransaction{s.tx}, nil).
		WithColocatedCapture(time.Duration(colocatedTestGrace) * time.Second)
	return recorderProcesses{s, repository, recordingpipeline.NewService(repository), workeridentity.ColocatedWorkerID(colocatedTestEnvironment, s.node)}
}

func (p recorderProcesses) register(t *testing.T, process utilities.ID, number int64) recordingpipeline.CaptureProcess {
	t.Helper()
	registered, err := p.service.RegisterCaptureProcess(t.Context(), recordingpipeline.CaptureProcessInput{WorkerID: p.workerID, ProcessID: process, Number: number})
	if err != nil {
		t.Fatalf("register process: %v", err)
	}
	return registered
}

func (p recorderProcesses) claimAs(t *testing.T, owner string, process utilities.ID) (recordingpipeline.Job, recordingpipeline.LeaseInput, error) {
	t.Helper()
	token := newCaptureRetryID(t).String()
	job, err := p.repository.Claim(t.Context(), recordingpipeline.ClaimInput{
		ManagedWorker: owner == p.worker, ClaimRequestID: newCaptureRetryID(t), Kind: recordingpipeline.JobKindCapture, SupportsCompletionOnly: true,
		Owner: owner, LeaseToken: token, ProcessID: process, LeaseFor: 90 * time.Second,
	})
	if err != nil {
		return job, recordingpipeline.LeaseInput{}, err
	}
	return job, recordingpipeline.LeaseInput{
		JobID: job.ID, AttemptCount: job.AttemptCount, FencingGeneration: job.FencingGeneration, CaptureEpoch: job.Authority.Envelope.CaptureEpoch,
		LeaseToken: token, LeaseOwner: owner, LeaseFor: 90 * time.Second, EnvelopeDigest: job.Authority.EnvelopeDigest,
	}, nil
}

// crash claims the class as process, then starts next in its place as a restart after kill -9 does.
func (p recorderProcesses) crash(t *testing.T, process, next utilities.ID, number int64) recordingpipeline.LeaseInput {
	t.Helper()
	_, lease, err := p.claimAs(t, p.worker, process)
	if err != nil {
		t.Fatalf("claim before the crash: %v", err)
	}
	if registered := p.register(t, next, number); !registered.Registered || registered.Number != number+1 || registered.EndedCaptures != 1 {
		t.Fatalf("the next process = %+v, want number %d and one ended capture", registered, number+1)
	}
	return lease
}

func TestARestartedRecorderRecordsTheClassOfItsDeadProcessAtOnce(t *testing.T) {
	p := newRecorderProcesses(t)
	first, second := newCaptureRetryID(t), newCaptureRetryID(t)
	if registered := p.register(t, first, 0); !registered.Registered || registered.Number != 1 || registered.EndedCaptures != 0 {
		t.Fatalf("first process = %+v", registered)
	}
	dead := p.crash(t, first, second, 1)
	var code, owner string
	if err := p.tx.QueryRow(t.Context(), `select error_code, lease_owner from recording_job_attempt_failures where job_id=$1 and attempt_count=$2`, p.fixture.jobID.Bytes(), dead.AttemptCount).Scan(&code, &owner); err != nil || code != "recorder_process_ended" || owner != p.worker {
		t.Fatalf("the crash must count as one failure of this node: code=%s owner=%s err=%v", code, owner, err)
	}
	job, next, err := p.claimAs(t, p.worker, second)
	if err != nil {
		t.Fatalf("the class waits although its recorder is back: %v", err)
	}
	if job.ID != dead.JobID || next.AttemptCount != dead.AttemptCount+1 || next.FencingGeneration != dead.FencingGeneration+1 || next.CaptureEpoch != dead.CaptureEpoch+1 {
		t.Fatalf("the class must go on under a new attempt, generation and epoch: %+v after %+v", next, dead)
	}
	if _, err := p.repository.Heartbeat(t.Context(), next); err != nil {
		t.Fatalf("the new process keeps its lease: %v", err)
	}
}

func TestWhatADeadRecorderStillSendsChangesNothing(t *testing.T) {
	p := newRecorderProcesses(t)
	first, second := newCaptureRetryID(t), newCaptureRetryID(t)
	p.register(t, first, 0)
	p.crash(t, first, second, 1)

	if late := p.register(t, first, 0); late.Registered || late.Number != 2 {
		t.Fatalf("its late start = %+v, want a refusal with number 2", late)
	}
	if _, _, err := p.claimAs(t, p.worker, first); !errors.Is(err, recordingpipeline.ErrJobNotFound) {
		t.Fatalf("its late claim = %v, want no job", err)
	}
	fleet := postgres.NewRecordingFleetAuthorityRepository(p.queries).WithColocatedCapture(time.Minute)
	dead := workeridentity.Identity{WorkerID: p.workerID, Role: workeridentity.RoleCapture, ProcessID: first}
	alive := dead
	alive.ProcessID = second
	for _, authorize := range []func(workeridentity.Identity) error{
		func(id workeridentity.Identity) error {
			return fleet.AuthorizeWorker(t.Context(), colocatedTestEnvironment, id)
		},
		func(id workeridentity.Identity) error {
			return fleet.AuthorizeWorkerClaim(t.Context(), colocatedTestEnvironment, id)
		},
	} {
		if err := authorize(dead); !errors.Is(err, recorderfleet.ErrProcessReplaced) {
			t.Fatalf("the dead process = %v, want ErrProcessReplaced", err)
		}
		if err := authorize(alive); err != nil {
			t.Fatalf("the living process: %v", err)
		}
	}
	if _, err := fleet.RecordWorkerObservation(t.Context(), colocatedTestEnvironment, recorderfleetauthority.WorkerObservation{Identity: dead, ObservedAt: time.Now()}); !errors.Is(err, recorderfleet.ErrNodeNotFound) {
		t.Fatalf("its late report closes the admission of the living one: %v", err)
	}

	// The answer to the second process got lost, and it asks again after it claimed.
	_, lease, err := p.claimAs(t, p.worker, second)
	if err != nil {
		t.Fatal(err)
	}
	if again := p.register(t, second, 1); !again.Registered || again.Number != 2 || again.EndedCaptures != 0 {
		t.Fatalf("the same request again = %+v", again)
	}
	if _, err := p.repository.Heartbeat(t.Context(), lease); err != nil {
		t.Fatalf("the repeat ended the process's own capture: %v", err)
	}
}

// A recorder of an earlier release names no process. After a rollback of the recorder it must still record.
func TestARecorderOfAnEarlierReleaseStillClaimsAfterARollback(t *testing.T) {
	p := newRecorderProcesses(t)
	p.register(t, newCaptureRetryID(t), 0)
	if _, _, err := p.claimAs(t, p.worker, utilities.ID{}); err != nil {
		t.Fatalf("claim without a process: %v", err)
	}
	if registered := p.register(t, newCaptureRetryID(t), 1); registered.EndedCaptures != 1 {
		t.Fatalf("the upgrade after it = %+v, want its capture ended", registered)
	}
}

func TestThreeCrashesInTenMinutesMoveTheClassToTheFleet(t *testing.T) {
	p := newRecorderProcesses(t)
	processes := []utilities.ID{newCaptureRetryID(t), newCaptureRetryID(t), newCaptureRetryID(t), newCaptureRetryID(t)}
	p.register(t, processes[0], 0)
	for crash := range 3 {
		if _, _, err := p.claimAs(t, fleetTestWorker, utilities.ID{}); !errors.Is(err, recordingpipeline.ErrJobNotFound) {
			t.Fatalf("after %d crashes the fleet took the class: %v", crash, err)
		}
		p.crash(t, processes[crash], processes[crash+1], int64(crash+1))
	}
	if _, _, err := p.claimAs(t, p.worker, processes[3]); !errors.Is(err, recordingpipeline.ErrJobNotFound) {
		t.Fatalf("after three crashes the node still takes the class: %v", err)
	}
	if _, _, err := p.claimAs(t, fleetTestWorker, utilities.ID{}); err != nil {
		t.Fatalf("after three crashes the fleet must take the class at once: %v", err)
	}
}

func TestOnlyCaptureLeasesOfTheRestartedWorkerEnd(t *testing.T) {
	p := newRecorderProcesses(t)
	first := newCaptureRetryID(t)
	p.register(t, first, 0)
	if _, _, err := p.claimAs(t, p.worker, first); err != nil {
		t.Fatal(err)
	}
	lease := func(kind, owner string) {
		execCleanupFixture(t, p.tx, `update recording_jobs set kind=$2, lease_owner=$3 where id=$1`, p.fixture.jobID.Bytes(), kind, owner)
	}
	leased := func() (state string) {
		if err := p.tx.QueryRow(t.Context(), `select state from recording_jobs where id=$1`, p.fixture.jobID.Bytes()).Scan(&state); err != nil {
			t.Fatal(err)
		}
		return state
	}
	lease("render", p.worker)
	if registered := p.register(t, newCaptureRetryID(t), 1); registered.EndedCaptures != 0 || leased() != "leased" {
		t.Fatalf("a job of another kind keeps its lease until it runs out: %+v state=%s", registered, leased())
	}
	lease("capture", fleetTestWorker)
	if registered := p.register(t, newCaptureRetryID(t), 2); registered.EndedCaptures != 0 || leased() != "leased" {
		t.Fatalf("another worker keeps its capture: %+v state=%s", registered, leased())
	}
	lease("capture", p.worker)
	if registered := p.register(t, newCaptureRetryID(t), 3); registered.EndedCaptures != 1 || leased() != "pending" {
		t.Fatalf("its own capture ends: %+v state=%s", registered, leased())
	}
}

func TestAWorkerWithoutARegistrationGetsNone(t *testing.T) {
	p := newRecorderProcesses(t)
	input := recordingpipeline.CaptureProcessInput{WorkerID: newCaptureRetryID(t), ProcessID: newCaptureRetryID(t)}
	if _, err := p.service.RegisterCaptureProcess(t.Context(), input); !errors.Is(err, recordingpipeline.ErrNoCaptureProcess) {
		t.Fatalf("a fleet worker = %v", err)
	}
	execCleanupFixture(t, p.tx, `update recording_colocated_capture_workers set state='revoked', revoked_at=now(), ready=false, admission_open=false, ready_capacity=0 where sfu_node=$1`, p.node)
	input.WorkerID = p.workerID
	if _, err := p.service.RegisterCaptureProcess(t.Context(), input); !errors.Is(err, recordingpipeline.ErrNoCaptureProcess) {
		t.Fatalf("a revoked worker = %v", err)
	}
}

// The class ends while its recorder is down. What it stored is finished, and a class that stored nothing fails as always.
func TestAClassThatEndsDuringTheCrashIsFinished(t *testing.T) {
	restart := func(t *testing.T, b *captureBudget) {
		t.Helper()
		workerID := newCaptureRetryID(t)
		execCleanupFixture(t, b.tx, `insert into recording_colocated_capture_workers(environment,sfu_node,worker_id) values ($1,$2,$3)`, colocatedTestEnvironment, "sfu-"+workerID.String(), workerID.Bytes())
		execCleanupFixture(t, b.tx, `update recording_jobs set lease_owner=$2 where id=$1`, b.f.jobID.Bytes(), workerID.String())
		b.endClass(t)
		registered, err := recordingpipeline.NewService(b.repository).RegisterCaptureProcess(t.Context(), recordingpipeline.CaptureProcessInput{WorkerID: workerID, ProcessID: newCaptureRetryID(t)})
		if err != nil || registered.EndedCaptures != 1 {
			t.Fatalf("restart = %+v, %v", registered, err)
		}
	}
	t.Run("with media", func(t *testing.T) {
		b := newCaptureBudget(t)
		b.store(t, "opus")
		restart(t, b)
		b.finish(t, 1)
	})
	t.Run("without media", func(t *testing.T) {
		b := newCaptureBudget(t)
		restart(t, b)
		if _, err := b.claim(t); err == nil {
			t.Fatal("an ended class without media was claimed")
		}
		if recording, reservation, _ := b.states(t); recording != "failed" || reservation != "released" {
			t.Fatalf("recording=%s reservation=%s", recording, reservation)
		}
	})
}
