package tests

import (
	"bufio"
	"bytes"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/features/media/sfu/internal/config"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// TestCaptureTapLatencyConsumerHelper is a separate capture-consumer process.
// It attaches eight copies of the five-track class shape to the measured class,
// reproducing the tap forwarding fanout of eight simultaneous classes.
func TestCaptureTapLatencyConsumerHelper(t *testing.T) {
	if os.Getenv("CAPTURE_TAP_LATENCY_HELPER") != "1" {
		t.Skip("latency consumer helper")
	}
	path, ownersValue, mode := os.Getenv("CAPTURE_TAP_LATENCY_SOCKET"), os.Getenv("CAPTURE_TAP_LATENCY_OWNERS"), os.Getenv("CAPTURE_TAP_LATENCY_MODE")
	ownerEpisodes := strings.Split(ownersValue, ",")
	conn, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	for tapIndex, ownerEpisode := range ownerEpisodes {
		parts := strings.SplitN(ownerEpisode, "@", 2)
		if len(parts) != 2 {
			fmt.Fprintln(os.Stderr, "bad owner episode list")
			os.Exit(2)
		}
		owner, episode := parts[0], parts[1]
		selectors := []protocol.CaptureTapTrackSelector{
			{Owner: owner, Track: "camera", Source: protocol.CaptureTapSourceCamera, Kind: protocol.CaptureTapKindVideo, Layer: protocol.CaptureTapLayerHigh},
			{Owner: owner, Track: "screen", Source: protocol.CaptureTapSourceScreen, Kind: protocol.CaptureTapKindVideo, Layer: protocol.CaptureTapLayerHigh},
			{Owner: owner, Track: "mic0", Source: protocol.CaptureTapSourceMicrophone, Kind: protocol.CaptureTapKindAudio, Layer: protocol.CaptureTapLayerAuto},
			{Owner: owner, Track: "mic1", Source: protocol.CaptureTapSourceMicrophone, Kind: protocol.CaptureTapKindAudio, Layer: protocol.CaptureTapLayerAuto},
			{Owner: owner, Track: "mic2", Source: protocol.CaptureTapSourceMicrophone, Kind: protocol.CaptureTapKindAudio, Layer: protocol.CaptureTapLayerAuto},
		}
		frame, err := protocol.EncodeCaptureTapStart(protocol.CaptureTapStart{TapID: uint32(tapIndex + 1), TenantID: scopeA.TenantID, EpisodeID: episode, Tracks: selectors})
		if err != nil || protocol.WriteCaptureTapFrame(conn, frame...) != nil {
			fmt.Fprintln(os.Stderr, "write tap start failed")
			os.Exit(1)
		}
	}
	if mode == "healthy" || mode == "crashed" {
		go func() {
			reader := protocol.NewCaptureTapFrameReader(conn)
			for {
				if _, _, err := reader.Read(); err != nil {
					return
				}
			}
		}()
	}
	fmt.Println("READY")
	_, _ = os.Stdin.Read(make([]byte, 1))
	os.Exit(0)
}

func tapLatencyOwnerEpisodes(owners, episodes []string) string {
	pairs := make([]string, len(owners))
	for index := range owners {
		pairs[index] = owners[index] + "@" + episodes[index]
	}
	return strings.Join(pairs, ",")
}

func startTapLatencyConsumer(t *testing.T, path, owner, mode string) *exec.Cmd {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=TestCaptureTapLatencyConsumerHelper")
	cmd.Env = append(os.Environ(), "CAPTURE_TAP_LATENCY_HELPER=1", "CAPTURE_TAP_LATENCY_SOCKET="+path, "CAPTURE_TAP_LATENCY_OWNERS="+owner, "CAPTURE_TAP_LATENCY_MODE="+mode)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	stderr := &bytes.Buffer{}
	cmd.Stderr = stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil || strings.TrimSpace(line) != "READY" {
		t.Fatalf("%s consumer ready %q err %v stderr %s", mode, line, err, stderr.String())
	}
	t.Cleanup(func() {
		if cmd.ProcessState == nil {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	})
	return cmd
}

type tapLatencyStats struct {
	n             int
	p50, p95, p99 float64
	j50, j95, j99 float64
}

func percentile(values []float64, percent float64) float64 {
	if len(values) == 0 {
		return 0
	}
	sort.Float64s(values)
	index := int((percent / 100) * float64(len(values)-1))
	return values[index]
}
func measureTapLatencyWindow(send *tapLatencySendLog, receive *tapLatencyReceiveLog, start, end time.Time) tapLatencyStats {
	var latencies []float64
	for _, arrival := range receive.snapshot() {
		if arrival.at.Before(start) || !arrival.at.Before(end) {
			continue
		}
		if sent, ok := send.at(arrival.sequence); ok {
			latencies = append(latencies, float64(arrival.at.Sub(sent).Microseconds())/1000)
		}
	}
	var jitter []float64
	for index := 1; index < len(latencies); index++ {
		delta := latencies[index] - latencies[index-1]
		if delta < 0 {
			delta = -delta
		}
		jitter = append(jitter, delta)
	}
	return tapLatencyStats{n: len(latencies), p50: percentile(append([]float64(nil), latencies...), 50), p95: percentile(append([]float64(nil), latencies...), 95), p99: percentile(append([]float64(nil), latencies...), 99), j50: percentile(append([]float64(nil), jitter...), 50), j95: percentile(append([]float64(nil), jitter...), 95), j99: percentile(append([]float64(nil), jitter...), 99)}
}
func medianTapLatency(stats []tapLatencyStats) tapLatencyStats {
	rows := tapLatencyStats{}
	collect := func(field func(tapLatencyStats) float64) []float64 {
		out := make([]float64, 0, len(stats))
		for _, row := range stats {
			out = append(out, field(row))
		}
		return out
	}
	rows.p50, rows.p95, rows.p99 = percentile(collect(func(s tapLatencyStats) float64 { return s.p50 }), 50), percentile(collect(func(s tapLatencyStats) float64 { return s.p95 }), 50), percentile(collect(func(s tapLatencyStats) float64 { return s.p99 }), 50)
	rows.j50, rows.j95, rows.j99 = percentile(collect(func(s tapLatencyStats) float64 { return s.j50 }), 50), percentile(collect(func(s tapLatencyStats) float64 { return s.j95 }), 50), percentile(collect(func(s tapLatencyStats) float64 { return s.j99 }), 50)
	return rows
}

// TestCaptureTapForwardingLatencyLoad measures subscriber-facing latency and
// jitter with no tap, a healthy eight-class-fanout consumer, a stalled consumer,
// and a SIGKILLed consumer process. Modes are interleaved for three rounds.
func TestCaptureTapForwardingLatencyLoad(t *testing.T) {
	if testing.Short() {
		t.Skip("capture tap forwarding latency measurement")
	}
	dir, err := os.MkdirTemp("/tmp", "taplatency")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	path := filepath.Join(dir, "tap.sock")
	svc := startService(t, newAuthority(t, "chalk test CA"), func(cfg *config.Config) {
		cfg.CaptureTapPath = path
		cfg.MaxPublishedPerSession = 5
		cfg.MaxSessions = 12
	})
	svc.grantSources(t, scopeA, scopeB)
	publisherConns := make([]string, 0, 8)
	sendLog := &tapLatencySendLog{sent: map[uint16]time.Time{}}
	var measuredPublication *tapLatencyPublication
	publisherEpisodes := make([]string, 0, 8)
	for class := 0; class < 8; class++ {
		publisherScope := scopeA
		publisherScope.EpisodeID = fmt.Sprintf("episode-latency-%d", class)
		publisherScope.ParticipantID = fmt.Sprintf("publisher-%d", class)
		publisherEpisodes = append(publisherEpisodes, publisherScope.EpisodeID)
		svc.grantSources(t, publisherScope)
		conn := svc.createSession(t, fmt.Sprintf("create-latency-publisher-%d", class), publisherScope)
		publisherConns = append(publisherConns, conn)
		if class == 0 {
			measuredPublication = publishMeasuredTapClass(t, svc, conn, publisherScope, sendLog)
		} else {
			publishMeasuredTapClass(t, svc, conn, publisherScope, nil)
		}
	}
	publisherConn := publisherConns[0]
	listenerScope := scopeB
	listenerScope.EpisodeID = publisherEpisodes[0]
	listenerConn := svc.createSession(t, "create-latency-listener", listenerScope)
	listener := newPeer(t)
	receiveLog := collectMeasuredTapCamera(listener)
	subscribeMeasuredTapCamera(t, svc, listener, listenerConn, listenerScope, publisherConn)
	deadline := time.Now().Add(5 * time.Second)
	for len(receiveLog.snapshot()) <= 10 && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if len(receiveLog.snapshot()) <= 10 {
		t.Fatalf("measured camera did not reach subscriber: publisher peer=%s listener peer=%s publisher tracks=%+v listener tracks=%+v", measuredPublication.peer.pc.ConnectionState(), listener.pc.ConnectionState(), svc.inspect(t, publisherConn, scopeA), svc.inspect(t, listenerConn, listenerScope))
	}

	// Discard connection startup, initial keyframe and NACK warm-up from every window.
	time.Sleep(time.Second)

	// The pull-request gate runs one short round as a correctness check of every
	// consumer mode. CAPTURE_TAP_LATENCY_FULL=1 runs the three interleaved
	// 750 ms rounds the measurement in the PR report used.
	roundCount, window := 1, 300*time.Millisecond
	if os.Getenv("CAPTURE_TAP_LATENCY_FULL") == "1" {
		roundCount, window = 3, 750*time.Millisecond
	}
	minimumPackets := int(80 * window / (750 * time.Millisecond))
	modes := []string{"off", "healthy", "stalled", "crashed"}
	rounds := map[string][]tapLatencyStats{}
	for round := 0; round < roundCount; round++ {
		for offset, mode := range modes {
			mode = modes[(offset+round)%len(modes)]
			if mode != "off" {
				cmd := startTapLatencyConsumer(t, path, tapLatencyOwnerEpisodes(publisherConns, publisherEpisodes), mode)
				if mode == "crashed" {
					time.Sleep(150 * time.Millisecond)
					_ = cmd.Process.Kill()
					_ = cmd.Wait()
				}
			}
			time.Sleep(180 * time.Millisecond)
			start := time.Now()
			time.Sleep(window)
			end := time.Now()
			stats := measureTapLatencyWindow(sendLog, receiveLog, start, end)
			if stats.n < minimumPackets {
				t.Fatalf("%s round %d measured only %d camera packets", mode, round, stats.n)
			}
			rounds[mode] = append(rounds[mode], stats)
			t.Logf("latency round=%d mode=%s n=%d delay_ms p50=%.3f p95=%.3f p99=%.3f jitter_ms p50=%.3f p95=%.3f p99=%.3f", round, mode, stats.n, stats.p50, stats.p95, stats.p99, stats.j50, stats.j95, stats.j99)
		}
	}
	for _, mode := range modes {
		median := medianTapLatency(rounds[mode])
		t.Logf("latency median mode=%s delay_ms p50=%.3f p95=%.3f p99=%.3f jitter_ms p50=%.3f p95=%.3f p99=%.3f rounds=%+v", mode, median.p50, median.p95, median.p99, median.j50, median.j95, median.j99, rounds[mode])
	}
}
