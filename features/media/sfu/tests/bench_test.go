package tests

// TestForwardingBench measures what one forwarded packet costs the node. The node runs as its own
// process, optionally pinned to a CPU set with taskset, so its CPU time is the node's alone; this
// test is the load: classes of Pion Participants that each publish a simulcast camera and a
// microphone and receive everyone else's. Every packet carries its send time, so the receivers
// also measure the forwarding latency. Run it on an amd64 host, never a laptop:
//
//	go build -o /tmp/sfu ./cmd/sfu
//	SFU_BENCH_BIN=/tmp/sfu SFU_BENCH_CPUS=0 SFU_BENCH_RESULT=/tmp/bench.json \
//	  taskset -c 2-7 go test ./tests -run '^TestForwardingBench$' -count=1 -v -timeout 30m
//
// SFU_BENCH_NODE_ENV adds node settings, as space-separated KEY=VALUE pairs.

import (
	"bufio"
	"cmp"
	"crypto/x509"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// benchLoad is the shape of one bench run.
type benchLoad struct {
	cpus                 string // the node's taskset CPU list; empty runs it unpinned
	classes, people      int
	cameraKbps           [2]int // h and l
	warmup, window       time.Duration
	nodeEnv              []string
	result, profile, log string
	label                string
}

func benchLoadFromEnv(t *testing.T) benchLoad {
	t.Helper()
	load := benchLoad{
		cpus: os.Getenv("SFU_BENCH_CPUS"), classes: 4, people: 4, cameraKbps: [2]int{1500, 300},
		warmup: 20 * time.Second, window: 60 * time.Second,
		nodeEnv: strings.Fields(os.Getenv("SFU_BENCH_NODE_ENV")),
		result:  os.Getenv("SFU_BENCH_RESULT"), profile: os.Getenv("SFU_BENCH_PROFILE"), log: os.Getenv("SFU_BENCH_NODE_LOG"),
		label: os.Getenv("SFU_BENCH_LABEL"),
	}
	for name, target := range map[string]any{
		"SFU_BENCH_CLASSES": &load.classes, "SFU_BENCH_PARTICIPANTS": &load.people, "SFU_BENCH_CAMERA_KBPS": &load.cameraKbps,
		"SFU_BENCH_WARMUP": &load.warmup, "SFU_BENCH_WINDOW": &load.window,
	} {
		value := os.Getenv(name)
		if value == "" {
			continue
		}
		var err error
		switch target := target.(type) {
		case *int:
			_, err = fmt.Sscan(value, target)
		case *time.Duration:
			*target, err = time.ParseDuration(value)
		case *[2]int:
			_, err = fmt.Sscanf(value, "%d,%d", &target[0], &target[1])
		}
		if err != nil {
			t.Fatalf("%s=%q: %v", name, value, err)
		}
	}
	return load
}

// benchResult is one run's measurement over its window.
type benchResult struct {
	Label        string  `json:"label,omitempty"`
	CPUs         string  `json:"cpus"`
	Cores        int     `json:"cores"`
	Classes      int     `json:"classes"`
	Participants int     `json:"participants"`
	WindowS      float64 `json:"windowSeconds"`
	NodeCPUS     float64 `json:"nodeCpuSeconds"`
	// NodeCPUShare is the node's CPU over the window as a share of its pinned cores.
	NodeCPUShare float64 `json:"nodeCpuShare"`
	Ingress      uint64  `json:"ingressPackets"`
	Egress       uint64  `json:"egressPackets"`
	Delivered    uint64  `json:"deliveredPackets"`
	IngressPPS   float64 `json:"ingressPps"`
	EgressPPS    float64 `json:"egressPps"`
	// USPerEgress is node CPU per forwarded packet; USPerPacket divides by every packet it handled.
	USPerEgress float64 `json:"usPerEgressPacket"`
	USPerPacket float64 `json:"usPerPacket"`
	// EgressPPSPerCore is what one fully used core forwards at this cost.
	EgressPPSPerCore float64 `json:"egressPpsPerCore"`
	// AudioLatencyUS is publisher to receiver, which the pacer never delays. VideoLatencyUS includes
	// the pacer spreading keyframes and the repairs, whose send time is the original's.
	AudioLatencyUS map[string]float64 `json:"audioLatencyUs"`
	VideoLatencyUS map[string]float64 `json:"videoLatencyUs"`
	PacerDropped   uint64             `json:"pacerDropped"`
	NodeRSSMiB     float64            `json:"nodeRssMiB"`
	// LoadCPUShare is the load generator's CPU as a share of its own cores; near 1 it, not the
	// node, limits the run.
	LoadCPUShare float64 `json:"loadCpuShare"`
}

func TestForwardingBench(t *testing.T) {
	binary := os.Getenv("SFU_BENCH_BIN")
	if binary == "" {
		t.Skip("SFU_BENCH_BIN is not set")
	}
	load := benchLoadFromEnv(t)
	node := startBenchNode(t, binary, load)
	latency := &benchLatency{}
	var classes []*benchClass
	for index := range load.classes {
		classes = append(classes, joinBenchClass(t, node.svc, load, index, latency))
	}
	t.Logf("%d classes of %d joined from CPUs %q; warming up %s", load.classes, load.people, readCPUList(), load.warmup)
	time.Sleep(load.warmup)

	start := node.sample(t, classes)
	latency.reset()
	profiled := make(chan error, 1)
	if load.profile != "" {
		go func() { profiled <- node.profile(load.profile, min(load.window, 15*time.Second)) }()
	}
	time.Sleep(load.window)
	end := node.sample(t, classes)
	if load.profile != "" {
		if err := <-profiled; err != nil {
			t.Errorf("profile: %v", err)
		}
	}

	result := benchResult{
		Label: load.label, CPUs: load.cpus, Cores: cpuCount(load.cpus), Classes: load.classes, Participants: load.people,
		WindowS:  end.at.Sub(start.at).Seconds(),
		NodeCPUS: end.cpu - start.cpu, Ingress: end.ingress - start.ingress, Egress: end.egress - start.egress,
		Delivered: end.delivered - start.delivered, PacerDropped: end.dropped - start.dropped, NodeRSSMiB: end.rssMiB,
		AudioLatencyUS: latency.audio.summary(), VideoLatencyUS: latency.video.summary(),
	}
	if cores := cpuCount(readCPUList()); cores > 0 {
		result.LoadCPUShare = (end.loadCPU - start.loadCPU) / result.WindowS / float64(cores)
	}
	result.IngressPPS = float64(result.Ingress) / result.WindowS
	result.EgressPPS = float64(result.Egress) / result.WindowS
	if result.Cores > 0 {
		result.NodeCPUShare = result.NodeCPUS / result.WindowS / float64(result.Cores)
	}
	if result.Egress > 0 {
		result.USPerEgress = result.NodeCPUS * 1e6 / float64(result.Egress)
		result.USPerPacket = result.NodeCPUS * 1e6 / float64(result.Egress+result.Ingress)
		result.EgressPPSPerCore = 1e6 / result.USPerEgress
	}
	encoded, err := json.MarshalIndent(result, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("bench result:\n%s", encoded)
	if load.result != "" {
		if err := os.WriteFile(load.result, append(encoded, '\n'), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if result.Egress == 0 || float64(result.Delivered) < 0.95*float64(result.Egress) {
		t.Errorf("the receivers got %d of %d forwarded packets", result.Delivered, result.Egress)
	}
}

// benchNode is the node process under measurement and a client for its control API.
type benchNode struct {
	svc *service
	pid int
}

func startBenchNode(t *testing.T, binary string, load benchLoad) *benchNode {
	t.Helper()
	dir := t.TempDir()
	ca := newAuthority(t, "bench-ca")
	_, serverCert, serverKey := ca.issue("localhost", x509.ExtKeyUsageServerAuth)
	control := freePort(t, "tcp4")
	env := append(os.Environ(),
		"SFU_CONTROL_ADDR=127.0.0.1:"+strconv.Itoa(control),
		"SFU_UDP_ADDR=127.0.0.1:"+strconv.Itoa(freePort(t, "udp4")),
		"SFU_TCP_ADDRS=", "SFU_TCP_ADDR=",
		"SFU_ANNOUNCE_IPS=127.0.0.1", "SFU_ICE_LOOPBACK=true",
		"SFU_TLS_CERT_FILE="+writeFile(t, dir, "server.pem", serverCert),
		"SFU_TLS_KEY_FILE="+writeFile(t, dir, "server.key", serverKey),
		"SFU_CLIENT_CA_FILE="+writeFile(t, dir, "ca.pem", ca.pem),
		"SFU_CLIENT_IDENTITY="+apiIdentity,
		"SFU_MAX_SESSIONS=1024", "SFU_PACKET_BUDGET=1000000", "SFU_EPISODE_PACKET_CEILING=1000000",
		// The bench drives the node past what admission would let a real node take, on purpose.
		"SFU_GUARD_MAX_STEAL_PERCENT=100", "SFU_GUARD_MAX_BUSY_PERCENT=100", "SFU_GUARD_MAX_SCHEDULER_LATENCY=5s",
		"SFU_GUARD_MAX_PACER_DROP_PERCENT=100", "SFU_GUARD_MAX_UDP_ERRORS_PER_SECOND=1000000",
	)
	env = append(env, load.nodeEnv...)
	command := exec.Command(binary)
	if load.cpus != "" {
		command = exec.Command("taskset", "-c", load.cpus, binary)
	}
	command.Env = env
	logPath := cmp.Or(load.log, filepath.Join(dir, "node.log"))
	logFile, err := os.Create(logPath)
	if err != nil {
		t.Fatal(err)
	}
	command.Stdout, command.Stderr = logFile, logFile
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = command.Process.Signal(syscall.SIGTERM)
		done := make(chan struct{})
		go func() { _ = command.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(30 * time.Second):
			_ = command.Process.Kill()
			<-done
		}
		_ = logFile.Close()
	})
	node := &benchNode{svc: &service{baseURL: "https://127.0.0.1:" + strconv.Itoa(control), client: clientFor(t, ca, ca, apiIdentity)}, pid: command.Process.Pid}
	eventually(t, "the bench node to answer /readyz", 20*time.Second, func() bool {
		var ready protocol.ReadyResponse
		return get(node.svc, "/readyz", &ready) == nil
	})
	return node
}

// freePort returns a port the kernel just had free on loopback.
func freePort(t *testing.T, network string) int {
	t.Helper()
	if network == "udp4" {
		conn, err := net.ListenPacket(network, "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		return conn.LocalAddr().(*net.UDPAddr).Port
	}
	listener, err := net.Listen(network, "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	return listener.Addr().(*net.TCPAddr).Port
}

// benchSample is the cumulative counts at one moment.
type benchSample struct {
	at                                  time.Time
	cpu, loadCPU                        float64 // node and load generator CPU seconds
	ingress, egress, delivered, dropped uint64
	rssMiB                              float64
}

func (n *benchNode) sample(t *testing.T, classes []*benchClass) benchSample {
	t.Helper()
	sample := benchSample{at: time.Now()}
	sample.cpu, sample.rssMiB = processCPU(t, n.pid)
	sample.loadCPU, _ = processCPU(t, os.Getpid())
	for _, class := range classes {
		for _, person := range class.people {
			sample.ingress += uint64(person.sent.Load())
			var inspected protocol.InspectResponse
			n.svc.mustCall(t, "/v1/sessions/"+person.conn+"/inspect", protocol.InspectRequest{Scope: person.scope}, &inspected)
			sent := inspected.Transport.Sent
			sample.egress += sent.Audio + sent.Video + sent.Repair + sent.Probe
			sample.dropped += inspected.Transport.Dropped
		}
		for _, receiver := range class.receivers {
			sample.delivered += receiver.packets.Load()
		}
	}
	return sample
}

// profile writes a CPU profile of the node for the duration.
func (n *benchNode) profile(path string, duration time.Duration) error {
	response, err := n.svc.client.Get(fmt.Sprintf("%s/debug/pprof/profile?seconds=%d", n.svc.baseURL, int(duration.Seconds())))
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != 200 {
		return fmt.Errorf("profile: %s", response.Status)
	}
	file, err := os.Create(path)
	if err != nil {
		return err
	}
	if _, err := io.Copy(file, response.Body); err != nil {
		_ = file.Close()
		return err
	}
	return file.Close()
}

// processCPU reads a Linux process's user and system CPU seconds and its resident memory.
func processCPU(t *testing.T, pid int) (seconds, rssMiB float64) {
	t.Helper()
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		t.Fatalf("the bench reads the node's CPU from /proc, which this host lacks: %v", err)
	}
	// The command name may hold spaces, so fields count from its closing parenthesis.
	fields := strings.Fields(string(raw[strings.LastIndexByte(string(raw), ')')+2:]))
	user, _ := strconv.ParseFloat(fields[11], 64)
	system, _ := strconv.ParseFloat(fields[12], 64)
	pages, _ := strconv.ParseFloat(fields[21], 64)
	const ticks = 100 // USER_HZ on every Linux the bench runs on
	return (user + system) / ticks, pages * float64(os.Getpagesize()) / (1 << 20)
}

// cpuCount counts the CPUs in a taskset list such as "0-3,6".
func cpuCount(list string) int {
	count := 0
	for part := range strings.SplitSeq(list, ",") {
		low, high, ranged := strings.Cut(part, "-")
		first, err := strconv.Atoi(low)
		if err != nil {
			continue
		}
		last := first
		if ranged {
			if last, err = strconv.Atoi(high); err != nil {
				continue
			}
		}
		count += last - first + 1
	}
	return count
}

// benchClass is one Episode of the bench: Participants that publish and receive each other.
type benchClass struct {
	people    []*participant
	receivers []*benchReceiver
}

func joinBenchClass(t *testing.T, svc *service, load benchLoad, index int, latency *benchLatency) *benchClass {
	t.Helper()
	class := &benchClass{}
	episode := fmt.Sprintf("bench-%d", index)
	t.Cleanup(func() {
		_, _ = svc.call(t, "/v1/episodes/end", protocol.EndEpisodeRequest{TenantID: liveTenant, EpisodeID: episode}, nil)
	})
	what := publishing{cameras: 1, chunks: [2]int{liveChunk, liveChunk},
		frameBytes: [3]int{frameBytes(load.cameraKbps[0]), frameBytes(load.cameraKbps[1])}, stamp: true}
	for person := range load.people {
		p := &participant{name: fmt.Sprintf("c%dp%d", index, person),
			scope: protocol.Scope{TenantID: liveTenant, EpisodeID: episode, ParticipantID: fmt.Sprintf("p%d", person), Generation: 1}}
		p.peer = newBenchPeer(t)
		class.receivers = append(class.receivers, receiveBench(p.peer, latency))
		var created protocol.CreateSessionResponse
		svc.mustCall(t, "/v1/sessions", protocol.CreateSessionRequest{OperationID: op(), Scope: p.scope}, &created)
		p.conn = created.ConnectionID
		svc.grantSources(t, p.scope)
		p.publish(t, svc, what)
		class.people = append(class.people, p)
	}
	for _, person := range class.people {
		var tracks []protocol.Track
		for _, other := range class.people {
			if other != person {
				tracks = append(tracks, remote(other, micName), remote(other, cameraTrack(0)))
			}
		}
		for batch := range slices.Chunk(tracks, protocol.MaxTracksPerRequest) {
			person.pull(t, svc, batch)
		}
	}
	return class
}

// newBenchPeer is a browser-like Pion peer on its own UDP socket, without the netem link.
func newBenchPeer(t *testing.T) *peer {
	t.Helper()
	conn, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return newPeerThrough(t, conn, true, true)
}

// benchReceiver counts what one Participant receives and records each packet's latency.
type benchReceiver struct {
	packets atomic.Uint64
}

func receiveBench(p *peer, latency *benchLatency) *benchReceiver {
	r := &benchReceiver{}
	p.pc.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		histogram := &latency.video
		if track.Kind() == webrtc.RTPCodecTypeAudio {
			histogram = &latency.audio
		}
		go func() {
			buffer := make([]byte, 1500)
			var packet rtp.Packet
			for {
				n, _, err := track.Read(buffer)
				if err != nil {
					return
				}
				at := benchClock()
				r.packets.Add(1)
				if packet.Unmarshal(buffer[:n]) != nil {
					continue
				}
				if sent, ok := readStamp(packet.Payload); ok {
					histogram.record(time.Duration(at - sent))
				}
			}
		}()
	})
	return r
}

// The bench stamps each packet's send time into the last bytes of its payload, after a marker,
// so a receiver in the same process measures latency on one clock.
var (
	benchEpoch  = time.Now()
	stampMarker = [4]byte{'s', 't', 'm', 'p'}
)

const stampSize = len(stampMarker) + 8

func benchClock() int64 { return int64(time.Since(benchEpoch)) }

// writeStamp writes the send time into the end of payload when it has room past the VP8 descriptor and header.
func writeStamp(payload []byte) {
	if len(payload) < 16+stampSize {
		return
	}
	tail := payload[len(payload)-stampSize:]
	copy(tail, stampMarker[:])
	binary.BigEndian.PutUint64(tail[len(stampMarker):], uint64(benchClock()))
}

func readStamp(payload []byte) (int64, bool) {
	if len(payload) < stampSize {
		return 0, false
	}
	tail := payload[len(payload)-stampSize:]
	if [4]byte(tail[:4]) != stampMarker {
		return 0, false
	}
	return int64(binary.BigEndian.Uint64(tail[4:])), true
}

// benchLatency is the latency of every packet the receivers got, by kind.
type benchLatency struct{ audio, video latencyHistogram }

func (l *benchLatency) reset() {
	l.audio.reset()
	l.video.reset()
}

// latencyHistogram counts latencies in 10 µs buckets up to 100 ms.
type latencyHistogram struct {
	mu      sync.Mutex
	buckets [10000]uint64
	over    uint64
	max     time.Duration
	count   uint64
}

const latencyBucket = 10 * time.Microsecond

func (h *latencyHistogram) record(d time.Duration) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.count++
	h.max = max(h.max, d)
	if index := int(d / latencyBucket); index >= 0 && index < len(h.buckets) {
		h.buckets[index]++
	} else {
		h.over++
	}
}

func (h *latencyHistogram) reset() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.buckets, h.over, h.max, h.count = [len(h.buckets)]uint64{}, 0, 0, 0
}

// summary reports the quantiles in microseconds, each the top of its bucket, or the maximum
// for one past the buckets.
func (h *latencyHistogram) summary() map[string]float64 {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := map[string]float64{"count": float64(h.count), "max": float64(h.max.Microseconds())}
	if h.count == 0 {
		return out
	}
	for _, q := range []struct {
		name  string
		share float64
	}{{"p50", 0.5}, {"p90", 0.9}, {"p99", 0.99}, {"p999", 0.999}} {
		want := uint64(math.Ceil(q.share * float64(h.count)))
		var seen uint64
		out[q.name] = float64(h.max.Microseconds())
		for index, count := range h.buckets {
			if seen += count; seen >= want {
				out[q.name] = float64((time.Duration(index+1) * latencyBucket).Microseconds())
				break
			}
		}
	}
	return out
}

// readCPUList is the CPUs the load generator may run on, for the log line that records the split.
func readCPUList() string {
	file, err := os.Open("/proc/self/status")
	if err != nil {
		return ""
	}
	defer file.Close()
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		if value, ok := strings.CutPrefix(scanner.Text(), "Cpus_allowed_list:"); ok {
			return strings.TrimSpace(value)
		}
	}
	return ""
}
