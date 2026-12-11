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
	"cmp"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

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
	grants := renewBenchGrants(node.svc)
	var classes []*benchClass
	for index := range load.classes {
		classes = append(classes, joinBenchClass(t, node.svc, grants, load, index, latency))
	}
	t.Cleanup(grants.stop)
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
	if err := grants.finish(); err != nil {
		t.Fatalf("source grants lapsed during the run: %v", err)
	}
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
