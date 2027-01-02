// Package config loads and bounds the SFU's configuration from the environment.
package config

import (
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"time"
)

// Config holds every tunable of the service. Load enforces the bounds.
type Config struct {
	// Incarnation names this process boot. Load makes it, so the log and metric exports can carry
	// it as the instance id before the node starts. A zero Config leaves it empty and the node
	// makes its own.
	Incarnation string
	// ControlAddr is the mutual-TLS control listener. It defaults to all
	// interfaces: the listener is public, and mutual TLS plus a firewall guard it.
	ControlAddr string
	// UDPAddr is the first UDP media port. The node binds UDPShards ports from it, one socket
	// each, and pins every session to the shard with the fewest; port 0 binds free ports.
	UDPAddr string
	// UDPShards is how many UDP media ports, each with its own socket and packet loops, the node
	// spreads its sessions over. The host and cloud firewalls must open every one of them.
	UDPShards int
	// TCPAddrs are the TCP listeners that carry media for a peer whose network blocks UDP (ICE-TCP).
	// Empty turns them off, and then such a peer can reach the node only through a TURN relay.
	TCPAddrs []string
	// AnnounceIPs are the addresses put into ICE candidates. Empty means the host's interfaces.
	AnnounceIPs []string
	// IncludeLoopback offers loopback ICE candidates. Only local runs and tests need it.
	IncludeLoopback bool
	// CaptureTapPath is the Unix socket of the experimental node-local recorder tap.
	// Empty disables it. The socket is node-local and 0600; the tap carries already
	// decrypted RTP only to a colocated recorder.
	CaptureTapPath string
	// UDPReceiveBuffer is the SO_RCVBUF size requested for the UDP socket. The
	// kernel grants at most net.core.rmem_max, so the host must raise it too.
	UDPReceiveBuffer int
	// UDPSendBuffer is the SO_SNDBUF size requested for the UDP socket. The kernel grants at most
	// net.core.wmem_max, so the host must raise it too. A full send buffer drops outgoing media.
	UDPSendBuffer int

	TLSCertFile    string
	TLSKeyFile     string
	ClientCAFile   string
	ClientIdentity string

	// SourceLeaseTTL is how long a granted source forwards without a renewing grant
	// while the API's renewal passes arrive. The API renews every live grant well inside it, so
	// a stop the node never heard of ends forwarding at expiry.
	// The default outlasts an API restart or deploy (see defaultSourceLeaseTTL).
	SourceLeaseTTL time.Duration
	// ControlSilenceAfter is how long without a complete renewal pass counts as the API being
	// silent. It is not a setting; tests shorten it.
	ControlSilenceAfter time.Duration
	// ControlSilenceHold is how long after the last pass the node keeps open source leases open
	// while the API is silent. 0 turns the hold off, so leases end at SourceLeaseTTL.
	ControlSilenceHold time.Duration

	MaxSessions                int
	MaxPublishedPerSession     int
	MaxSubscriptionsPerSession int
	// MaxCapturesPerEpisode is the most capture sessions one Episode holds, such as a recording and a
	// transcription capture. 0 turns capture sessions off: the node refuses a capture create.
	MaxCapturesPerEpisode int
	// MaxCaptureSubscriptions is the most tracks one capture session pulls. A capture takes every
	// Participant's microphone and camera, so it needs more than a Participant's limit.
	MaxCaptureSubscriptions int
	MaxRequestBytes         int64
	// PacketBudget is the node's admission budget in packets/s, in plus out, set by the node size
	// (SFU_NODE_SIZE). It bounds the Episodes placed on the node; joins may take their charges past it
	// (see growthShare in internal/media).
	PacketBudget int
	// VideoStreamCost is the reserved packets/s of one camera sent to one subscriber, at its top
	// layer. CameraUplinkCost is what the camera's publisher sends the node: every simulcast
	// layer, because publishers keep sending all of them. AudioStreamCost is one microphone's
	// packets/s per hop. The defaults come from the 2.5 Mbit/s h and 650 kbit/s l layers SDK builds
	// sent before h was capped at 1.5 Mbit/s (30 frames/s, 1,150-byte payloads, ceil(bytes/1150)
	// packets a frame): h sends 300 and l 90, 390 on the uplink. They stay until those builds age
	// out; docs/plans/sfu-capacity-calibration.md has the measured 1.5 Mbit/s costs.
	VideoStreamCost  int
	CameraUplinkCost int
	AudioStreamCost  int
	// CamerasPerParticipant is the most cameras one Participant publishes. Admission reserves
	// for that many, and a push of one more is refused. A device switch keeps its section.
	CamerasPerParticipant int
	// MaxEpisodeParticipants caps live sessions in one Episode. It is a safety bound, not the
	// admission rule: the packet budget refuses a large Episode first on today's node sizes.
	MaxEpisodeParticipants int
	// EpisodePacketCeiling is the most packets/s, ingress plus egress including repair, that one
	// Episode may use. The allocator lowers and pauses camera video to stay under it, so an
	// Episode reserves at most this much. Audio, the screen share and camera uplinks are never
	// lowered, so a join or screen share whose mandatory media cannot fit under it is refused.
	EpisodePacketCeiling int
	// LargeCallParticipants is the Episode size past which a subscriber is assumed to show
	// cameras as small tiles, which the SDK requests at the low layer. 0 turns that off. Past it
	// admission reserves SmallTileStreamCost, the low layer's packets/s to one subscriber, for
	// every camera but one featured Participant's, and the Episode's ceiling is the node budget.
	LargeCallParticipants int
	SmallTileStreamCost   int
	// ScreenStreamCost is the packets/s one hop of the screen share's video is assumed to need.
	// Screen video has no lower layer, so the allocator cannot reduce it.
	ScreenStreamCost int
	// Memory caps one ingress stream's retransmission history (one second at most) and one
	// subscriber's pacer queue.
	Memory Memory
	// Guard closes admission of new Episodes while the host cannot serve them on time.
	Guard Guard
	// Telemetry exports the node's metrics.
	Telemetry Telemetry
	// NegotiationTimeout is how long a server offer waits for the client's answer before the session closes. It outlasts
	// the SDK's whole SDP operation (NEGOTIATION_TIMEOUT_MS, 35 s, in sdks/typescript/client/src/media/sfu-limits.ts): on a
	// 2G link the offer and the answer can each take 10 s or more to cross, and a session closed while the answer is still on
	// its way costs the client a full replacement (#1980).
	NegotiationTimeout time.Duration
	ConnectTimeout     time.Duration
	ShutdownTimeout    time.Duration
}

// Memory holds the per-stream byte caps of the design's memory budget.
type Memory struct {
	HistoryHighBytes   int // camera "h", or a camera without simulcast
	HistoryLowBytes    int // camera "l" and any lower layer
	HistoryScreenBytes int
	PacerQueueBytes    int
}

// Guard holds the host-health thresholds that close admission of new Episodes.
type Guard struct {
	// MaxStealPercent is the CPU steal, over Window, above which new Episodes are refused.
	MaxStealPercent float64
	// MaxBusyPercent is the host CPU time spent working, steal and idle excluded, over Window,
	// above which new Episodes are refused.
	MaxBusyPercent float64
	// MaxSchedulerLatency is the Go scheduler latency p99, over the last 10 seconds, above which
	// new Episodes are refused.
	MaxSchedulerLatency time.Duration
	// MaxPacerDropPercent is the share of video the pacers dropped for a full queue, over Window,
	// above which new Episodes are refused.
	MaxPacerDropPercent float64
	// MaxUDPErrorsPerSecond is the host's UDP datagrams dropped per second for a full receive or
	// send buffer, over Window, above which new Episodes are refused.
	MaxUDPErrorsPerSecond int
	Window                time.Duration
}

// nodes is the table of node sizes, ports and guard limits. The deploy scripts and the infrastructure
// stack read the same file, so a node is described once. A size's packet budget admits only as many
// classes as keep the node's own CPU under about 65% of what its vCPUs deliver at the worst steal
// seen (52% over 10 s): a recorded 3-person class with one camera each reserves 5510 packets/s and
// costs about 8% of one vCPU, so 22000 admits 3 on 1 vCPU and 36000 admits 6 on 2 (docs/plans/sfu-capacity-calibration.md).
// A size's session limit sits above every session its packet charges can seat, so packets decide what a
// node takes and the limit only bounds a fault (TestPacketsFillANodeBeforeSessionsDo).
// Production closes admission to new Episodes at 40% steal; the other environments keep 25 so the
// guard stays easy to exercise there.
//
//go:embed node.json
var nodesJSON []byte

type nodeTable struct {
	Ports struct {
		Control int `json:"control"`
		Media   int `json:"media"`
	} `json:"ports"`
	DefaultSize string `json:"defaultSize"`
	Sizes       map[string]struct {
		PacketBudget int `json:"packetBudget"`
		MaxSessions  int `json:"maxSessions"`
	} `json:"sizes"`
	StealPercent struct {
		Production int `json:"production"`
		Other      int `json:"other"`
	} `json:"stealPercent"`
}

var nodes = func() nodeTable {
	var table nodeTable
	if err := json.Unmarshal(nodesJSON, &table); err != nil {
		panic(fmt.Sprintf("node.json: %v", err))
	}
	return table
}()

// Lookup reads one setting, like os.LookupEnv.
type Lookup func(key string) (string, bool)

// controlSilenceAfter is three of the API's 5 s lease renewal intervals
// (providerbridge.SourceLeaseRenewInterval), so one lost pass is not a silence.
const controlSilenceAfter = 15 * time.Second

// minSourceLeaseTTL leaves the node time to notice a silence before any lease lapses.
const minSourceLeaseTTL = 2 * controlSilenceAfter

// defaultControlSilenceHold is the longest API outage a call's media survives. It is also the longest
// that somebody removed during the outage can go on with a modified client.
const defaultControlSilenceHold = 10 * time.Minute

// defaultSourceLeaseTTL bounds a stop the node never heard of while the API is up: its source
// forwards for at most this long. A stop the node did hear of takes effect at once. An API outage
// does not run into it (see defaultControlSilenceHold), except with an API that sends no passes: in
// the staging recovery run an outage of 84 s stopped a call's media for 39 s under a 15 s lease.
const defaultSourceLeaseTTL = time.Minute

// Load reads SFU_* settings. It reports every invalid setting at once.
func Load(lookup Lookup) (Config, error) {
	r := reader{lookup: lookup}
	size := r.text("SFU_NODE_SIZE", nodes.DefaultSize)
	node, known := nodes.Sizes[size]
	if !known {
		r.fail("SFU_NODE_SIZE", fmt.Errorf("%q is not a node size in node.json", size))
	}
	environment := r.text("SFU_ENVIRONMENT", "local")
	stealPercent := nodes.StealPercent.Other
	if environment == "production" {
		stealPercent = nodes.StealPercent.Production
	}
	cfg := Config{
		Incarnation:                newIncarnation(),
		ControlAddr:                r.text("SFU_CONTROL_ADDR", fmt.Sprintf(":%d", nodes.Ports.Control)),
		UDPAddr:                    r.text("SFU_UDP_ADDR", fmt.Sprintf(":%d", nodes.Ports.Media)),
		UDPShards:                  r.integer("SFU_UDP_SHARDS", 1, 1, 64),
		TCPAddrs:                   tcpAddrs(r),
		AnnounceIPs:                r.list("SFU_ANNOUNCE_IPS"),
		IncludeLoopback:            r.boolean("SFU_ICE_LOOPBACK", false),
		CaptureTapPath:             r.text("SFU_CAPTURE_TAP_PATH", ""),
		UDPReceiveBuffer:           r.integer("SFU_UDP_RECEIVE_BUFFER", 8<<20, 256<<10, 64<<20),
		UDPSendBuffer:              r.integer("SFU_UDP_SEND_BUFFER", 8<<20, 256<<10, 64<<20),
		TLSCertFile:                r.required("SFU_TLS_CERT_FILE"),
		TLSKeyFile:                 r.required("SFU_TLS_KEY_FILE"),
		ClientCAFile:               r.required("SFU_CLIENT_CA_FILE"),
		ClientIdentity:             r.required("SFU_CLIENT_IDENTITY"),
		SourceLeaseTTL:             r.duration("SFU_SOURCE_LEASE_TTL", defaultSourceLeaseTTL, minSourceLeaseTTL, 2*time.Minute),
		ControlSilenceAfter:        controlSilenceAfter,
		ControlSilenceHold:         r.duration("SFU_CONTROL_SILENCE_HOLD", defaultControlSilenceHold, 0, time.Hour),
		MaxSessions:                r.integer("SFU_MAX_SESSIONS", node.MaxSessions, 1, 1024),
		MaxPublishedPerSession:     r.integer("SFU_MAX_PUBLISHED_PER_SESSION", 8, 1, 32),
		MaxSubscriptionsPerSession: r.integer("SFU_MAX_SUBSCRIPTIONS_PER_SESSION", 0, 1, 512),
		MaxCapturesPerEpisode:      r.integer("SFU_MAX_CAPTURES_PER_EPISODE", 2, 0, 8),
		MaxCaptureSubscriptions:    r.integer("SFU_MAX_CAPTURE_SUBSCRIPTIONS", 0, 1, 512),
		MaxRequestBytes:            int64(r.integer("SFU_MAX_REQUEST_BYTES", 384<<10, 384<<10, 1<<20)),
		PacketBudget:               r.integer("SFU_PACKET_BUDGET", node.PacketBudget, 1000, 1000000),
		VideoStreamCost:            r.integer("SFU_VIDEO_STREAM_COST", 300, 1, 10000),
		CameraUplinkCost:           r.integer("SFU_CAMERA_UPLINK_COST", 390, 1, 10000),
		CamerasPerParticipant:      r.integer("SFU_CAMERAS_PER_PARTICIPANT", 1, 1, 8),
		AudioStreamCost:            r.integer("SFU_AUDIO_STREAM_COST", 50, 1, 10000),
		MaxEpisodeParticipants:     r.integer("SFU_MAX_EPISODE_PARTICIPANTS", defaultMaxEpisodeParticipants, 1, 64),
		EpisodePacketCeiling:       r.integer("SFU_EPISODE_PACKET_CEILING", 11520, 1000, 1000000),
		LargeCallParticipants:      r.integer("SFU_LARGE_CALL_PARTICIPANTS", 6, 0, 64),
		SmallTileStreamCost:        r.integer("SFU_SMALL_TILE_STREAM_COST", 90, 1, 10000),
		ScreenStreamCost:           r.integer("SFU_SCREEN_STREAM_COST", 210, 1, 10000),
		Memory: Memory{
			HistoryHighBytes:   r.integer("SFU_HISTORY_HIGH_BYTES", 400<<10, 16<<10, 4<<20),
			HistoryLowBytes:    r.integer("SFU_HISTORY_LOW_BYTES", 128<<10, 16<<10, 4<<20),
			HistoryScreenBytes: r.integer("SFU_HISTORY_SCREEN_BYTES", 320<<10, 16<<10, 4<<20),
			PacerQueueBytes:    r.integer("SFU_PACER_QUEUE_BYTES", 128<<10, 16<<10, 4<<20),
		},
		Guard: Guard{
			MaxStealPercent:       float64(r.integer("SFU_GUARD_MAX_STEAL_PERCENT", stealPercent, 1, 100)),
			MaxBusyPercent:        float64(r.integer("SFU_GUARD_MAX_BUSY_PERCENT", 90, 1, 100)),
			MaxSchedulerLatency:   r.duration("SFU_GUARD_MAX_SCHEDULER_LATENCY", 20*time.Millisecond, time.Millisecond, 5*time.Second),
			MaxPacerDropPercent:   float64(r.integer("SFU_GUARD_MAX_PACER_DROP_PERCENT", 5, 1, 100)),
			MaxUDPErrorsPerSecond: r.integer("SFU_GUARD_MAX_UDP_ERRORS_PER_SECOND", 5, 1, 1000000),
			Window:                r.duration("SFU_GUARD_WINDOW", 30*time.Second, 5*time.Second, 10*time.Minute),
		},
		Telemetry: Telemetry{
			OTLPEndpoint: r.text("SFU_OTLP_ENDPOINT", ""),
			OTLPInsecure: r.boolean("SFU_OTLP_INSECURE", false),
			Environment:  environment,
			Version:      r.text("SFU_VERSION", "dev"),
			Interval:     r.duration("SFU_OTLP_INTERVAL", 10*time.Second, time.Second, 5*time.Minute),
		},
		NegotiationTimeout: r.duration("SFU_NEGOTIATION_TIMEOUT", 40*time.Second, time.Second, time.Minute),
		ConnectTimeout:     r.duration("SFU_CONNECT_TIMEOUT", 60*time.Second, 5*time.Second, 10*time.Minute),
		ShutdownTimeout:    r.duration("SFU_SHUTDOWN_TIMEOUT", 15*time.Second, time.Second, time.Minute),
	}
	r.callShapeLimits(&cfg)
	for _, ip := range cfg.AnnounceIPs {
		if net.ParseIP(ip) == nil {
			r.fail("SFU_ANNOUNCE_IPS", fmt.Errorf("%q is not an IP address", ip))
		}
	}
	if err := validateTelemetry(cfg.Telemetry); err != nil {
		r.errs = append(r.errs, err)
	}
	if err := errors.Join(r.errs...); err != nil {
		return Config{}, fmt.Errorf("invalid SFU configuration: %w", err)
	}
	return cfg, nil
}
