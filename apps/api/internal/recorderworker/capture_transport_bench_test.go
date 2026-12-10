package recorderworker

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"runtime"
	"strconv"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

const captureBenchClasses = 8

type captureBenchTrack struct {
	Class         int
	Owner         string
	Track         string
	MID           string
	Source        captureplane.TrackSource
	Kind          captureplane.TrackKind
	Codec         string
	PayloadType   uint8
	ClockRate     uint32
	PacketsPerSec int
	PayloadBytes  int
	StreamID      uint32
}

func captureBenchShape() []captureBenchTrack {
	var tracks []captureBenchTrack
	stream := uint32(1)
	for class := 0; class < captureBenchClasses; class++ {
		prefix := fmt.Sprintf("c%d", class)
		add := func(owner, track, source, kind, codec string, payloadType uint8, clock uint32, pps, bytes int) {
			captureSource := captureplane.TrackSourceCamera
			if source == "microphone" {
				captureSource = captureplane.TrackSourceMicrophone
			} else if source == "screen" {
				captureSource = captureplane.TrackSourceScreen
			}
			captureKind := captureplane.TrackKindVideo
			if kind == "audio" {
				captureKind = captureplane.TrackKindAudio
			}
			tracks = append(tracks, captureBenchTrack{Class: class, Owner: owner, Track: track, MID: strconv.Itoa(len(tracks)), Source: captureSource, Kind: captureKind, Codec: codec, PayloadType: payloadType, ClockRate: clock, PacketsPerSec: pps, PayloadBytes: bytes, StreamID: stream})
			stream++
		}
		add(prefix+"-p0", prefix+"-camera", "camera", "video", "vp8", 96, 90000, 163, 1150)
		add(prefix+"-p1", prefix+"-screen", "screen", "video", "vp8", 96, 90000, 210, 160)
		for mic := 0; mic < 3; mic++ {
			add(fmt.Sprintf("%s-p%d", prefix, mic), fmt.Sprintf("%s-mic%d", prefix, mic), "microphone", "audio", "opus", 111, 48000, 50, 80)
		}
	}
	return tracks
}

type captureBenchStats struct {
	Packets        uint64  `json:"packets"`
	Mallocs        uint64  `json:"mallocs"`
	AllocBytes     uint64  `json:"alloc_bytes"`
	NumGC          uint32  `json:"num_gc"`
	FirstLatencyMs float64 `json:"first_latency_ms"`
	Uploads        uint64  `json:"uploads"`
	UploadBytes    uint64  `json:"upload_bytes"`
	PeakRSSBytes   uint64  `json:"peak_rss_bytes"`
	WallMs         int64   `json:"wall_ms"`
}
type captureBenchWire struct {
	Type    string            `json:"type"`
	Offers  []string          `json:"offers,omitempty"`
	Answers []string          `json:"answers,omitempty"`
	Stats   captureBenchStats `json:"stats,omitempty"`
}
type captureBenchMem struct {
	mallocs uint64
	allocs  uint64
	gcs     uint32
}

func captureBenchMemNow() captureBenchMem {
	var stats runtime.MemStats
	runtime.ReadMemStats(&stats)
	return captureBenchMem{mallocs: stats.Mallocs, allocs: stats.TotalAlloc, gcs: stats.NumGC}
}
func captureBenchFinishStats(started time.Time, baseline captureBenchMem, packets uint64, first time.Time, sink *captureBenchSink) captureBenchStats {
	now := captureBenchMemNow()
	stats := captureBenchStats{Packets: packets, Mallocs: now.mallocs - baseline.mallocs, AllocBytes: now.allocs - baseline.allocs, NumGC: now.gcs - baseline.gcs, PeakRSSBytes: captureBenchRSS(), WallMs: time.Since(started).Milliseconds()}
	if !first.IsZero() {
		stats.FirstLatencyMs = float64(first.Sub(started).Microseconds()) / 1000
	}
	if sink != nil {
		stats.Uploads = sink.uploads.Load()
		stats.UploadBytes = sink.uploadBytes.Load()
	}
	return stats
}
func captureBenchSendStats(stats captureBenchStats) {
	_ = json.NewEncoder(os.Stdout).Encode(captureBenchWire{Type: "stats", Stats: stats})
}
func captureBenchSpecMap() map[string]captureBenchTrack {
	result := map[string]captureBenchTrack{}
	for _, spec := range captureBenchShape() {
		result[spec.Track] = spec
	}
	return result
}
func captureBenchPulled(spec captureBenchTrack) captureplane.PulledCaptureTrack {
	return captureplane.PulledCaptureTrack{CaptureTrack: captureplane.CaptureTrack{OwnerReference: captureplane.ProviderReference(spec.Owner), TrackReference: captureplane.ProviderReference(spec.Track), Source: spec.Source, Kind: spec.Kind, RequestedLayer: captureplane.TrackLayerHigh}, MID: captureplane.ProviderReference(spec.MID)}
}
func TestCaptureBenchHelper(t *testing.T) {
	if os.Getenv("CAPTURE_BENCH_HELPER") != "1" {
		t.Skip("benchmark helper")
	}
	var err error
	switch os.Getenv("CAPTURE_BENCH_ROLE") {
	case "webrtc-sfu":
		err = runCaptureBenchWebRTCSFU()
	case "webrtc-capture":
		err = runCaptureBenchWebRTCCapture()
	case "tap-sfu":
		err = runCaptureBenchTapSFU()
	case "tap-capture":
		err = runCaptureBenchTapCapture()
	default:
		err = errors.New("CAPTURE_BENCH_ROLE missing")
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	os.Exit(0)
}
func captureBenchPct(cpu time.Duration, wall time.Duration) float64 {
	if wall <= 0 {
		return 0
	}
	return float64(cpu) / float64(wall) * 100
}
func captureBenchPerPacket(amount, packets uint64) float64 {
	if packets == 0 {
		return 0
	}
	return float64(amount) / float64(packets)
}
func reportCaptureBenchResult(b *testing.B, result captureBenchResult) {
	sfuPct := captureBenchPct(result.sfuCPU, result.wall)
	capturePct := captureBenchPct(result.captureCPU, result.wall)
	b.ReportMetric(sfuPct, "sfu_cpu_pct")
	b.ReportMetric(capturePct, "capture_cpu_pct")
	b.ReportMetric(sfuPct+capturePct, "combined_cpu_pct")
	b.ReportMetric(captureBenchPerPacket(result.sfu.Mallocs, result.sfu.Packets), "sfu_allocs_pkt")
	b.ReportMetric(captureBenchPerPacket(result.capture.Mallocs, result.capture.Packets), "capture_allocs_pkt")
	b.ReportMetric(captureBenchPerPacket(result.sfu.AllocBytes, result.sfu.Packets), "sfu_bytes_pkt")
	b.ReportMetric(captureBenchPerPacket(result.capture.AllocBytes, result.capture.Packets), "capture_bytes_pkt")
	b.ReportMetric(float64(result.captureRSS)/(1<<20), "capture_rss_mb")
	b.ReportMetric(float64(result.sfuRSS)/(1<<20), "sfu_rss_mb")
	b.ReportMetric(result.capture.FirstLatencyMs, "first_ms")
	b.Logf("%s cadence=%dms wall=%s sfu=%d packets %.1f%%cpu %.2f allocs/pkt %.1fB/pkt rss=%d; capture=%d packets %.1f%%cpu %.2f allocs/pkt %.1fB/pkt rss=%d first=%.2fms uploads=%d/%d bytes", result.path, result.cadenceMs, result.wall, result.sfu.Packets, sfuPct, captureBenchPerPacket(result.sfu.Mallocs, result.sfu.Packets), captureBenchPerPacket(result.sfu.AllocBytes, result.sfu.Packets), result.sfuRSS, result.capture.Packets, capturePct, captureBenchPerPacket(result.capture.Mallocs, result.capture.Packets), captureBenchPerPacket(result.capture.AllocBytes, result.capture.Packets), result.captureRSS, result.capture.FirstLatencyMs, result.capture.Uploads, result.capture.UploadBytes)
}

// BenchmarkCaptureTransport compares the two colocated capture transports in
// separate SFU and capture processes. Both write the same 8-class media shape
// into the same real bundle assembly, AES-256-GCM encryption and HTTPS upload
// path. Run with -benchtime=1x; each measurement supplies its own duration.
// BenchmarkCaptureTransport compares the two colocated capture transports in
// separate SFU and capture processes. Both write the same 8-class media shape
// into the same real bundle assembly, AES-256-GCM encryption and HTTPS upload
// path. Run with -benchtime=1x; each measurement supplies its own duration.
func BenchmarkCaptureTransport(b *testing.B) {
	if testing.Short() {
		b.Skip("capture transport benchmark")
	}
	duration := 3 * time.Second
	if value := os.Getenv("CAPTURE_BENCH_DURATION"); value != "" {
		parsed, err := time.ParseDuration(value)
		if err != nil {
			b.Fatal(err)
		}
		duration = parsed
	}
	for _, path := range []string{"webrtc", "tap"} {
		for _, cadence := range []int64{5000, 10000} {
			b.Run(fmt.Sprintf("%s/cadence_%ds", path, cadence/1000), func(b *testing.B) {
				for iteration := 0; iteration < b.N; iteration++ {
					result := runCaptureBenchPath(b, path, cadence, duration)
					reportCaptureBenchResult(b, result)
				}
			})
		}
	}
}
