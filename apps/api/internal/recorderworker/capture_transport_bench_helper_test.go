package recorderworker

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime/pprof"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/rtp"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

func captureBenchPayload(spec captureBenchTrack) []byte {
	payload := make([]byte, spec.PayloadBytes)
	for index := range payload {
		payload[index] = byte(index*31 + int(spec.StreamID))
	}
	if len(payload) > 0 && spec.Kind == captureplane.TrackKindVideo {
		payload[0] = 0x10 // VP8 start-of-partition, partition zero
	}
	return payload
}
func captureBenchSendLoop(ctx context.Context, spec captureBenchTrack, sent *atomic.Uint64, write func(*rtp.Packet) error, wg *sync.WaitGroup) {
	wg.Go(func() {
		payload := captureBenchPayload(spec)
		interval := time.Duration(int64(time.Second) / int64(spec.PacketsPerSec))
		next := time.Now().Add(interval)
		sequence := uint16(spec.StreamID * 977)
		timestamp := uint32(spec.StreamID * 3000)
		tick := uint32(max(1, int(spec.ClockRate)/spec.PacketsPerSec))
		packet := &rtp.Packet{Header: rtp.Header{Version: 2, Marker: true, PayloadType: spec.PayloadType, SSRC: spec.StreamID * 1000}, Payload: payload}
		timer := time.NewTimer(interval)
		defer timer.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-timer.C:
			}
			packet.Header.SequenceNumber = sequence
			packet.Header.Timestamp = timestamp
			if err := write(packet); err == nil {
				sent.Add(1)
			}
			sequence++
			timestamp += tick
			next = next.Add(interval)
			timer.Reset(time.Until(next))
		}
	})
}
func captureBenchStartProfile() (*os.File, error) {
	prefix := os.Getenv("CAPTURE_BENCH_PPROF")
	if prefix == "" {
		return nil, nil
	}
	if err := os.MkdirAll(filepath.Dir(prefix), 0o755); err != nil {
		return nil, err
	}
	path := prefix + "-" + os.Getenv("CAPTURE_BENCH_ROLE") + ".pprof"
	file, err := os.Create(path)
	if err != nil {
		return nil, err
	}
	if err := pprof.StartCPUProfile(file); err != nil {
		_ = file.Close()
		return nil, err
	}
	return file, nil
}
func captureBenchStopProfile(file *os.File) {
	if file == nil {
		return
	}
	pprof.StopCPUProfile()
	_ = file.Close()
}
func captureBenchInt64Env(key string, fallback int64) int64 {
	value, err := strconv.ParseInt(os.Getenv(key), 10, 64)
	if err != nil || value <= 0 {
		return fallback
	}
	return value
}

type captureBenchChild struct {
	cmd    *exec.Cmd
	stdin  *json.Encoder
	stdout *json.Decoder
	stderr *bytes.Buffer
	role   string
}

func startCaptureBenchChild(t testing.TB, role, socketPath string) *captureBenchChild {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=TestCaptureBenchHelper")
	cmd.Env = append(os.Environ(),
		"CAPTURE_BENCH_HELPER=1",
		"CAPTURE_BENCH_ROLE="+role,
		"CAPTURE_BENCH_SOCKET="+socketPath,
		"CAPTURE_BENCH_CADENCE_MS="+os.Getenv("CAPTURE_BENCH_CADENCE_MS"),
		"CAPTURE_BENCH_UPLOAD="+os.Getenv("CAPTURE_BENCH_UPLOAD"),
		"CAPTURE_BENCH_CA="+os.Getenv("CAPTURE_BENCH_CA"),
	)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	stderr := &bytes.Buffer{}
	cmd.Stderr = stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	child := &captureBenchChild{cmd: cmd, stdin: json.NewEncoder(stdin), stdout: json.NewDecoder(stdout), stderr: stderr, role: role}
	t.Cleanup(func() {
		if cmd.ProcessState == nil {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	})
	return child
}
func (c *captureBenchChild) read(t testing.TB) captureBenchWire {
	t.Helper()
	var message captureBenchWire
	if err := c.stdout.Decode(&message); err != nil {
		t.Fatalf("%s message: %v stderr=%s", c.role, err, c.stderr.String())
	}
	return message
}
func (c *captureBenchChild) write(t testing.TB, message captureBenchWire) {
	t.Helper()
	if err := c.stdin.Encode(message); err != nil {
		t.Fatalf("%s write %s: %v stderr=%s", c.role, message.Type, err, c.stderr.String())
	}
}
func (c *captureBenchChild) finish(t testing.TB) (captureBenchStats, time.Duration, uint64) {
	t.Helper()
	var stats captureBenchStats
	for {
		message := c.read(t)
		if message.Type == "stats" {
			stats = message.Stats
			break
		}
	}
	if err := c.cmd.Wait(); err != nil {
		t.Fatalf("%s helper: %v stderr=%s", c.role, err, c.stderr.String())
	}
	cpu, rss := captureBenchProcessUsage(c.cmd)
	return stats, cpu, rss
}

type captureBenchResult struct {
	path       string
	cadenceMs  int64
	wall       time.Duration
	sfu        captureBenchStats
	capture    captureBenchStats
	sfuCPU     time.Duration
	captureCPU time.Duration
	sfuRSS     uint64
	captureRSS uint64
}

func runCaptureBenchPath(t testing.TB, path string, cadenceMs int64, duration time.Duration) captureBenchResult {
	t.Helper()
	var uploaded atomic.Uint64
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n, _ := io.Copy(io.Discard, r.Body)
		uploaded.Add(uint64(n))
		w.WriteHeader(http.StatusNoContent)
	}))
	defer server.Close()
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})
	os.Setenv("CAPTURE_BENCH_UPLOAD", server.URL)
	os.Setenv("CAPTURE_BENCH_CA", string(ca))
	os.Setenv("CAPTURE_BENCH_CADENCE_MS", strconv.FormatInt(cadenceMs, 10))
	defer os.Unsetenv("CAPTURE_BENCH_UPLOAD")
	defer os.Unsetenv("CAPTURE_BENCH_CA")
	defer os.Unsetenv("CAPTURE_BENCH_CADENCE_MS")

	dir, err := os.MkdirTemp("/tmp", "capbench")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	socketPath := filepath.Join(dir, "tap.sock")
	var sfu, capture *captureBenchChild
	if path == "webrtc" {
		sfu = startCaptureBenchChild(t, "webrtc-sfu", socketPath)
		capture = startCaptureBenchChild(t, "webrtc-capture", socketPath)
		offers := sfu.read(t)
		if offers.Type != "offers" {
			t.Fatalf("sfu sent %s", offers.Type)
		}
		capture.write(t, offers)
		answers := capture.read(t)
		if answers.Type != "answers" {
			t.Fatalf("capture sent %s", answers.Type)
		}
		sfu.write(t, answers)
		sfu.write(t, captureBenchWire{Type: "start"})
		capture.write(t, captureBenchWire{Type: "start"})
	} else {
		sfu = startCaptureBenchChild(t, "tap-sfu", socketPath)
		capture = startCaptureBenchChild(t, "tap-capture", socketPath)
		ready := capture.read(t)
		if ready.Type != "ready" {
			t.Fatalf("capture sent %s", ready.Type)
		}
	}
	benchStarted := time.Now()
	time.Sleep(duration)
	sfu.write(t, captureBenchWire{Type: "stop"})
	capture.write(t, captureBenchWire{Type: "stop"})
	sfuStats, sfuCPU, sfuRSS := sfu.finish(t)
	captureStats, captureCPU, captureRSS := capture.finish(t)
	return captureBenchResult{path: path, cadenceMs: cadenceMs, wall: time.Since(benchStarted), sfu: sfuStats, capture: captureStats, sfuCPU: sfuCPU, captureCPU: captureCPU, sfuRSS: max(sfuRSS, sfuStats.PeakRSSBytes), captureRSS: max(captureRSS, captureStats.PeakRSSBytes)}
}
