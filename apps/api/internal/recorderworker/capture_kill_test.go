package recorderworker

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/adapters/pion"
	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
)

// The kill proof runs the colocated pair, the SFU's tap and the real capture attempt, in one helper process whose
// object store and commits live on disk, then SIGKILLs it mid-bundle, as losing the node would.
const (
	captureKillHelperEnv = "CAPTURE_KILL_HELPER_DIR"
	captureKillCommits   = "commits.jsonl"
	captureKillStarted   = "started"
	// captureKillUpload is how long the helper's object store takes per upload, so a kill can land inside one.
	captureKillUpload = 400 * time.Millisecond
)

type captureKillCommit struct {
	Sequence    uint64 `json:"sequence"`
	Object      string `json:"object"`
	SHA256      string `json:"sha256"`
	MediaStart  int64  `json:"media_start_ms"`
	MediaEnd    int64  `json:"media_end_ms"`
	CommittedAt int64  `json:"committed_at_unix_ms"`
}

// captureKillStorage is the R2 bucket and the API's commit table of the proof: an upload lands whole or not at all
// (a temporary file renamed into place, as an object store makes a PUT visible), and a commit is one fsynced line.
type captureKillStorage struct {
	*captureTestStorage
	dir string
}

func (s *captureKillStorage) Upload(ctx context.Context, input CaptureObjectUpload) error {
	name := fmt.Sprintf("object-%06d.enc", input.Upload.Reservation.Sequence)
	temporary := filepath.Join(s.dir, name+".uploading")
	if err := os.WriteFile(temporary, input.Body[:len(input.Body)/2], 0o600); err != nil {
		return err
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(captureKillUpload):
	}
	file, err := os.OpenFile(temporary, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		return err
	}
	_, err = file.Write(input.Body[len(input.Body)/2:])
	if err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(temporary, filepath.Join(s.dir, name))
}

func (s *captureKillStorage) Commit(ctx context.Context, input CaptureBundleCommit) error {
	if err := s.captureTestStorage.Commit(ctx, input); err != nil {
		return err
	}
	line, err := json.Marshal(captureKillCommit{
		Sequence: input.Reservation.Sequence, Object: fmt.Sprintf("object-%06d.enc", input.Reservation.Sequence), SHA256: input.ObjectSHA256,
		MediaStart: input.Bundle.Manifest.MediaRange.StartMilliseconds, MediaEnd: input.Bundle.Manifest.MediaRange.EndMilliseconds,
		CommittedAt: time.Now().UnixMilli(),
	})
	if err != nil {
		return err
	}
	file, err := os.OpenFile(filepath.Join(s.dir, captureKillCommits), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, err = file.Write(append(line, '\n'))
	if err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	return err
}

// TestCaptureKillHelper is the colocated node: the tap SFU publishing real-time speech and the capture attempt
// recording it. It runs until the proof kills it.
func TestCaptureKillHelper(t *testing.T) {
	dir := os.Getenv(captureKillHelperEnv)
	if dir == "" {
		t.Skip("run by TestSIGKILLMidRecordingKeepsEveryCommittedBundle")
	}
	now := time.Now().UTC()
	sfu := startPacedTapTestSFU(t, true)
	plans := &tapTestPlans{next: make(chan captureplan.Plan, 4)}
	storage := &captureKillStorage{captureTestStorage: &captureTestStorage{key: bytesOf(0x24)}, dir: dir}
	factory, err := NewPionCaptureAttemptFactory(PionCaptureAttemptFactoryConfig{
		Signaling: &tapTestSignaling{}, Plans: plans, Keys: storage, Objects: storage, Bundles: storage, Lifecycle: &captureTestLifecycle{},
		NewPeer:        func(pion.Config) (CapturePeer, error) { return nil, errors.New("no WebRTC in tap mode") },
		CaptureTapPath: sfu.path,
	})
	if err != nil {
		t.Fatal(err)
	}
	created, err := factory.NewCaptureAttempt(t.Context(), tapTestClaim(t, now))
	if err != nil {
		t.Fatal(err)
	}
	attempt := created.(*PionCaptureAttempt)
	authority := captureplan.PlanAuthority{
		PlanHandle: attempt.authority.PlanHandle, TenantID: attempt.authority.TenantID, SpaceID: attempt.authority.SpaceID, EpisodeID: attempt.authority.EpisodeID,
		RecordingID: attempt.authority.RecordingID, JobID: attempt.authority.JobID, AttemptCount: attempt.authority.AttemptCount,
		FencingGeneration: attempt.authority.FencingGeneration, CaptureEpoch: attempt.authority.CaptureEpoch, EnvelopeDigest: attempt.authority.EnvelopeDigest,
	}
	plans.next <- capturePlanWatchPlan(t, authority, 1, now, captureplan.StopStateRunning, capturePlanWatchPulledTrack(t, "0", "alice"))
	if err := os.WriteFile(filepath.Join(dir, captureKillStarted), []byte(strconv.FormatInt(time.Now().UnixMilli(), 10)), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Fatalf("the capture ended before the kill: %v", attempt.Run(context.Background()))
}

// TestSIGKILLMidRecordingKeepsEveryCommittedBundle kills the SFU and its colocated worker together while a bundle is
// open and another may be uploading. Every bundle committed before the kill must still be whole, decrypt and verify
// against its committed checksum, in an unbroken sequence; the only other state is at most one upload that never
// became an object; and what was lost is bounded by the bundle cadence plus one upload.
func TestSIGKILLMidRecordingKeepsEveryCommittedBundle(t *testing.T) {
	t.Parallel()
	if testing.Short() {
		t.Skip("records about 25 seconds of real-time speech")
	}
	dir := t.TempDir()
	helper := exec.Command(os.Args[0], "-test.run=^TestCaptureKillHelper$", "-test.timeout=5m")
	helper.Env = append(os.Environ(), captureKillHelperEnv+"="+dir)
	helper.Stdout, helper.Stderr = os.Stderr, os.Stderr
	if err := helper.Start(); err != nil {
		t.Fatal(err)
	}
	exited := make(chan error, 1)
	go func() { exited <- helper.Wait() }()
	t.Cleanup(func() { _ = helper.Process.Kill() })

	deadline := time.Now().Add(90 * time.Second)
	for len(readCaptureKillCommits(t, dir)) < 2 {
		select {
		case err := <-exited:
			t.Fatalf("the helper exited before two bundles were committed: %v", err)
		case <-time.After(100 * time.Millisecond):
		}
		if time.Now().After(deadline) {
			t.Fatal("two bundles were not committed in 90 s")
		}
	}
	// Mid-way through the third bundle: its media is in memory only. CAPTURE_KILL_AFTER_MS moves the kill, to sweep it
	// across a whole bundle and its upload.
	after := 5 * time.Second
	if value, err := strconv.Atoi(os.Getenv("CAPTURE_KILL_AFTER_MS")); err == nil {
		after = time.Duration(value) * time.Millisecond
	}
	time.Sleep(after)
	killedAt := time.Now()
	if err := helper.Process.Signal(syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	if err := <-exited; err == nil || !strings.Contains(err.Error(), "killed") {
		t.Fatalf("helper exit = %v, want killed", err)
	}

	commits := readCaptureKillCommits(t, dir)
	started, err := os.ReadFile(filepath.Join(dir, captureKillStarted))
	if err != nil {
		t.Fatal(err)
	}
	startedAt, err := strconv.ParseInt(string(started), 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	key := bytesOf(0x24)
	for index, commit := range commits {
		if commit.Sequence != uint64(index) {
			t.Fatalf("commit %d has sequence %d: the committed bundles are not one unbroken run", index, commit.Sequence)
		}
		body, err := os.ReadFile(filepath.Join(dir, commit.Object))
		if err != nil {
			t.Fatalf("committed bundle %d is gone after the kill: %v", index, err)
		}
		if sum := sha256.Sum256(body); hex.EncodeToString(sum[:]) != commit.SHA256 {
			t.Fatalf("committed bundle %d does not match its committed checksum", index)
		}
		bundle, err := recordingbundle.Decrypt(key, body)
		if err != nil {
			t.Fatalf("committed bundle %d no longer decrypts and verifies: %v", index, err)
		}
		if bundle.Manifest.Sequence != commit.Sequence || len(bundle.Fragments) == 0 {
			t.Fatalf("committed bundle %d holds sequence %d and %d fragments", index, bundle.Manifest.Sequence, len(bundle.Fragments))
		}
		// A bundle starts at its first packet, one 20 ms frame after the last packet of the bundle before.
		if index > 0 && (commit.MediaStart < commits[index-1].MediaEnd || commit.MediaStart-commits[index-1].MediaEnd > 100) {
			t.Fatalf("bundle %d starts at %d ms, the one before ends at %d ms", index, commit.MediaStart, commits[index-1].MediaEnd)
		}
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	objects, uploading := 0, 0
	for _, entry := range entries {
		switch {
		case strings.HasSuffix(entry.Name(), ".enc"):
			objects++
		case strings.HasSuffix(entry.Name(), ".uploading"):
			uploading++
		}
	}
	if objects-len(commits) > 1 || uploading > 1 {
		t.Fatalf("after the kill %d objects for %d commits and %d partial uploads; want at most one of each outstanding", objects, len(commits), uploading)
	}
	last := commits[len(commits)-1]
	// The tap paces media at wall time, so media received by the kill is the time since the plan started.
	unpersisted := killedAt.Sub(time.UnixMilli(startedAt)) - time.Duration(last.MediaEnd)*time.Millisecond
	t.Logf("killed %d ms after the plan started; %d bundles committed, the last ending at %d ms; unpersisted media at the kill %.1f s; %d uncommitted objects, %d partial uploads",
		killedAt.UnixMilli()-startedAt, len(commits), last.MediaEnd, unpersisted.Seconds(), objects-len(commits), uploading)
	if limit := time.Duration(recordingbundle.MaxBundleDurationMilliseconds)*time.Millisecond + captureKillUpload + 2*time.Second; unpersisted > limit {
		t.Fatalf("%.1f s of media was unpersisted at the kill, want at most %s", unpersisted.Seconds(), limit)
	}
}

func readCaptureKillCommits(t *testing.T, dir string) []captureKillCommit {
	t.Helper()
	file, err := os.Open(filepath.Join(dir, captureKillCommits))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	var commits []captureKillCommit
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		var commit captureKillCommit
		if err := json.Unmarshal(scanner.Bytes(), &commit); err != nil {
			// A kill can cut the last line short; it was never acknowledged, so it is not a commit.
			break
		}
		commits = append(commits, commit)
	}
	return commits
}
