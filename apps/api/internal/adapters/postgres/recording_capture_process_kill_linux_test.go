package postgres_test

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/capturesignaling"
	"github.com/q9labs/chalk/apps/api/internal/httpapi"
	"github.com/q9labs/chalk/apps/api/internal/recorderfleet"
	"github.com/q9labs/chalk/apps/api/internal/recorderfleetauthority"
	"github.com/q9labs/chalk/apps/api/internal/recorderworker"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

// The kill proof runs real recorder processes, with their lock, their client and their daemon, against the real worker
// routes on Postgres. Only the media is missing: an attempt just holds its lease.
const (
	recorderProcessURLEnv  = "CHALK_TEST_RECORDER_PROCESS_URL"
	recorderProcessCertEnv = "CHALK_TEST_RECORDER_PROCESS_CERT"
	recorderProcessClasses = 3
)

type holdingAttempt struct{}

func (holdingAttempt) Run(ctx context.Context) error                    { <-ctx.Done(); return ctx.Err() }
func (holdingAttempt) RenewLease(capturesignaling.WorkerLease) error    { return nil }
func (holdingAttempt) Close(context.Context) error                      { return nil }
func (holdingAttempt) Observed() *recordingpipeline.CaptureObservations { return nil }
func (holdingAttempt) NewCaptureAttempt(context.Context, recorderworker.ClaimResult) (recorderworker.CaptureAttempt, error) {
	return holdingAttempt{}, nil
}

func TestRecorderProcessHelper(t *testing.T) {
	base, err := url.Parse(os.Getenv(recorderProcessURLEnv))
	if err != nil || base.Host == "" {
		t.Skip("run by TestAKilledRecorderIsReplacedAtOnce")
	}
	client := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}} //nolint:gosec // the server is this test's own
	control, err := recorderworker.NewControlPlaneClientWithURLAndUploader(base, client, client)
	if err != nil {
		t.Fatal(err)
	}
	// One slot stays free and keeps asking for work.
	daemon, err := recorderworker.NewCaptureDaemon(control, holdingAttempt{}, recorderworker.CaptureDaemonConfig{Slots: recorderProcessClasses + 1, NoWorkWait: 100 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	reporter, err := recorderworker.NewReadinessReporter(control)
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM)
	defer stop()
	worker, err := recorderworker.TakeWorker(ctx, control, os.Getenv(recorderProcessCertEnv))
	if err != nil {
		t.Fatal(err)
	}
	_ = reporter.Run(worker, daemon)
	if cause := context.Cause(worker); errors.Is(cause, recorderworker.ErrProcessReplaced) {
		t.Fatal(cause)
	}
}

// killProofWorker answers every request as the one colocated worker, through the real registration checks.
type killProofWorker struct {
	repository postgres.RecordingFleetAuthorityRepository
	identity   workeridentity.Identity
}

func (w killProofWorker) Verify(*http.Request) (workeridentity.Identity, error) {
	return w.identity, nil
}
func (w killProofWorker) AuthorizeWorker(ctx context.Context, identity workeridentity.Identity) error {
	return w.repository.AuthorizeWorker(ctx, colocatedTestEnvironment, identity)
}
func (w killProofWorker) AuthorizeWorkerClaim(ctx context.Context, identity workeridentity.Identity) error {
	return w.repository.AuthorizeWorkerClaim(ctx, colocatedTestEnvironment, identity)
}
func (w killProofWorker) RecordWorkerObservation(ctx context.Context, observation recorderfleetauthority.WorkerObservation) (recorderfleet.NodeObservation, error) {
	return w.repository.RecordWorkerObservation(ctx, colocatedTestEnvironment, observation)
}

type killProof struct {
	pool    *pgxpool.Pool
	service recordingpipeline.Service
	worker  workeridentity.Identity
	env     []string
}

func newKillProof(t *testing.T) killProof {
	t.Helper()
	pool := stoppedCompletionPool(t)
	node := newColocatedScenario(t)
	for class := range recorderProcessClasses {
		s := node
		if class > 0 {
			s = newColocatedScenario(t)
			s.setBinding(t, `update episodes set config_snapshot = jsonb_set(config_snapshot, '{media_plane_binding,node}', to_jsonb($2::text))
				where id=(select episode_id from recordings where id=$1)`, s.fixture.recordingID.Bytes(), node.node)
		}
		s.setBinding(t, `delete from recording_job_attempt_authorities where job_id=$1`, s.fixture.jobID.Bytes())
		if err := s.tx.Commit(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	proof := killProof{pool: pool, worker: workeridentity.Identity{WorkerID: workeridentity.ColocatedWorkerID(colocatedTestEnvironment, node.node), Role: workeridentity.RoleCapture}}
	proof.service = recordingpipeline.NewService(postgres.NewRecordingPipelineRepositoryWithPool(pool).WithColocatedCapture(time.Minute))
	worker := killProofWorker{postgres.NewRecordingFleetAuthorityRepository(sqlc.New(pool)).WithColocatedCapture(time.Minute), proof.worker}
	verifier, err := recorderfleetauthority.NewBoundWorkerVerifier(worker, worker)
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewTLSServer(httpapi.NewRecorderWorkerRouterWithControls(proof.service, verifier, httpapi.RecorderWorkerControlServices{FleetAuthority: worker}))
	t.Cleanup(server.Close)
	proof.env = append(os.Environ(), recorderProcessURLEnv+"="+server.URL, recorderProcessCertEnv+"="+recorderCertificate(t, proof.worker))
	return proof
}

func recorderCertificate(t *testing.T, worker workeridentity.Identity) string {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	name := &url.URL{Scheme: "spiffe", Host: "chalk.test", Path: "/environment/nightly/capture/" + worker.WorkerID.String()}
	certificate, err := x509.CreateCertificate(rand.Reader, &x509.Certificate{SerialNumber: big.NewInt(1), URIs: []*url.URL{name}}, &x509.Certificate{SerialNumber: big.NewInt(1)}, key.Public(), key)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "worker.crt")
	if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: certificate}), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

type recorderProcessLog struct {
	mu   sync.Mutex
	text bytes.Buffer
}

func (l *recorderProcessLog) Write(data []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.text.Write(data)
}

func (l *recorderProcessLog) has(text string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return strings.Contains(l.text.String(), text)
}

type runningRecorder struct {
	*exec.Cmd
	log *recorderProcessLog
}

func (p killProof) start(t *testing.T) runningRecorder {
	t.Helper()
	recorder := runningRecorder{exec.Command(os.Args[0], "-test.run=^TestRecorderProcessHelper$", "-test.timeout=2m"), &recorderProcessLog{}}
	recorder.Env, recorder.Stdout, recorder.Stderr = p.env, recorder.log, recorder.log
	if err := recorder.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = recorder.Process.Kill()
		if t.Failed() {
			t.Logf("recorder %d:\n%s", recorder.Process.Pid, recorder.log.text.String())
		}
	})
	return recorder
}

func (p killProof) wait(t *testing.T, what string, done func() bool) time.Duration {
	t.Helper()
	started := time.Now()
	for !done() {
		if time.Since(started) > 20*time.Second {
			t.Fatalf("not within 20 s: %s", what)
		}
		time.Sleep(20 * time.Millisecond)
	}
	return time.Since(started)
}

// recording says whether every class is leased in the given attempt after the first, under the given process number.
func (p killProof) recording(t *testing.T, number, attempt int) func() bool {
	return func() bool {
		var current, leased int
		if err := p.pool.QueryRow(t.Context(), `select process_number,
			(select count(*) from recording_jobs job where job.state='leased' and job.lease_owner=worker.worker_id::text and job.fencing_generation = (
				select min(authority.fencing_generation) from recording_job_attempt_authorities authority where authority.job_id=job.id) + $2)
			from recording_colocated_capture_workers worker where worker_id=$1`, p.worker.WorkerID.Bytes(), attempt).Scan(&current, &leased); err != nil {
			t.Fatal(err)
		}
		return current == number && leased == recorderProcessClasses
	}
}

func (p killProof) wantFailures(t *testing.T, want int) {
	t.Helper()
	var failures int
	if err := p.pool.QueryRow(t.Context(), `select count(*) from recording_job_attempt_failures where error_code='recorder_process_ended'`).Scan(&failures); err != nil || failures != want {
		t.Fatalf("crash failures = %d, %v; want %d", failures, err, want)
	}
}

func TestAKilledRecorderIsReplacedAtOnce(t *testing.T) {
	proof := newKillProof(t)
	first := proof.start(t)
	proof.wait(t, "the first recorder records every class", proof.recording(t, 1, 0))

	second := proof.start(t)
	proof.wait(t, "the second recorder says that it waits", func() bool { return second.log.has("still runs on this host") })
	if !proof.recording(t, 1, 0)() {
		t.Fatal("a second recorder took something while the first one lives")
	}

	if err := first.Process.Signal(syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	gap := proof.wait(t, "the second recorder records every class again", proof.recording(t, 2, 1))
	t.Logf("%d classes were recorded again %s after kill -9", recorderProcessClasses, gap.Round(time.Millisecond))
	if gap > 10*time.Second {
		t.Fatalf("the classes waited %s", gap)
	}
	proof.wantFailures(t, recorderProcessClasses)

	// A planned stop hands its captures back itself, so the next recorder finds nothing to end.
	third := proof.start(t)
	proof.wait(t, "the third recorder waits", func() bool { return third.log.has("still runs on this host") })
	if err := second.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	if err := second.Wait(); err != nil {
		t.Fatalf("planned stop: %v", err)
	}
	proof.wait(t, "the third recorder records every class", proof.recording(t, 3, 2))
	proof.wantFailures(t, recorderProcessClasses)

	// A recorder without this host's lock registers. The living one must end, and its captures are nobody's.
	other := recordingpipeline.CaptureProcessInput{WorkerID: proof.worker.WorkerID, ProcessID: newCaptureRetryID(t), Number: 3}
	if process, err := proof.service.RegisterCaptureProcess(t.Context(), other); err != nil || process.EndedCaptures != recorderProcessClasses {
		t.Fatalf("other registration = %+v, %v", process, err)
	}
	ended := make(chan error, 1)
	go func() { ended <- third.Wait() }()
	select {
	case err := <-ended:
		if err == nil || !third.log.has(recorderworker.ErrProcessReplaced.Error()) {
			t.Fatalf("the replaced recorder ended with %v", err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("the replaced recorder still runs")
	}
}
