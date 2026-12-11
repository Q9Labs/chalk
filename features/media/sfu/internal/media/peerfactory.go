package media

import (
	"fmt"
	"io"
	"net/netip"
	"sync/atomic"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/interceptor"
	"github.com/pion/rtcp"
	"github.com/pion/sdp/v3"
	"github.com/pion/stun/v4"
	"github.com/pion/transport/v5/packetio"
	"github.com/pion/webrtc/v4"

	"github.com/q9labs/chalk/features/media/sfu/internal/config"
	"github.com/q9labs/chalk/features/media/sfu/internal/dataplane"
)

// peerFactory builds each session's peer connection from settings every
// session shares.
type peerFactory struct {
	engine   *webrtc.MediaEngine
	registry *interceptor.Registry
	settings webrtc.SettingEngine
	// fastPath sends outgoing RTP through a dataplane.Sender (config.Config.SRTPFastPath).
	fastPath bool
}

// newPeer builds a peer connection on one UDP shard's ICE mux whose RTCP stream buffers hand
// every transport-wide feedback report to feedback. Each peer connection gets its own API
// because the buffer factory is the only place Pion passes every stream's RTCP through, and it
// has no other way to tell peer connections apart.
func (f *peerFactory) newPeer(shard *udpShard, feedback *transport) (*webrtc.PeerConnection, error) {
	settings := f.settings
	settings.SetICEUDPMux(shard.mux)
	settings.BufferFactory = func(packetType packetio.BufferPacketType, ssrc uint32) io.ReadWriteCloser {
		buffer := boundedBuffer(packetType, ssrc)
		if packetType != packetio.RTCPBufferPacket {
			return buffer
		}
		return feedbackBuffer{packetBuffer: buffer, transport: feedback}
	}
	settings.SetICEBindingRequestHandler(selectFirstCheckedPair())
	registry := &interceptor.Registry{}
	var sender *dataplane.Sender
	if conn, ok := shard.media.(dataplane.AddrPortWriter); ok && f.fastPath {
		export := &dataplane.KeyExport{}
		export.Configure(&settings)
		sender = dataplane.NewSender(export, conn)
		registry.Add(sender.Factory())
	}
	registry.Add(sharedInterceptors{f.registry})
	api := webrtc.NewAPI(webrtc.WithMediaEngine(f.engine), webrtc.WithInterceptorRegistry(registry), webrtc.WithSettingEngine(settings))
	pc, err := api.NewPeerConnection(webrtc.Configuration{})
	if err != nil || sender == nil {
		return pc, err
	}
	pc.SCTP().Transport().ICETransport().OnSelectedCandidatePairChange(func(pair *webrtc.ICECandidatePair) {
		sender.SetRemote(udpRemote(pair))
	})
	return pc, nil
}

// sharedInterceptors builds the factory's interceptors for each peer, after its sender.
type sharedInterceptors struct{ *interceptor.Registry }

func (s sharedInterceptors) NewInterceptor(id string) (interceptor.Interceptor, error) {
	return s.Build(id)
}

// udpRemote is the remote address of a UDP pair, or nil for a TCP pair the sender cannot use.
func udpRemote(pair *webrtc.ICECandidatePair) *netip.AddrPort {
	if pair == nil || pair.Remote == nil || pair.Remote.Protocol != webrtc.ICEProtocolUDP {
		return nil
	}
	addr, err := netip.ParseAddr(pair.Remote.Address)
	if err != nil {
		return nil
	}
	remote := netip.AddrPortFrom(addr.Unmap(), pair.Remote.Port)
	return &remote
}

// selectFirstCheckedPair returns a binding request handler that selects the
// pair of the peer's first authenticated connectivity check. The node is ICE-lite,
// so on its own it waits for the browser's USE-CANDIDATE, which Chrome sends on a
// later check about a second after the first one, and only then answers the DTLS
// handshake the browser already started. Selecting the first checked pair lets
// DTLS run as soon as the browser can reach the node; the browser's nomination
// still switches the pair, because a lite agent accepts every nomination.
func selectFirstCheckedPair() func(*stun.Message, ice.Candidate, ice.Candidate, *ice.CandidatePair) bool {
	var selected atomic.Bool
	return func(*stun.Message, ice.Candidate, ice.Candidate, *ice.CandidatePair) bool {
		return selected.CompareAndSwap(false, true)
	}
}

// newPeerFactory negotiates only the codecs the node forwards: Opus, Opus in RED, and VP8.
// Feedback is limited to the keyframe requests the node relays to the publisher.
func newPeerFactory(cfg config.Config, tcpMux ice.TCPMux) (*peerFactory, error) {
	engine := &webrtc.MediaEngine{}
	opus := webrtc.RTPCodecParameters{RTPCodecCapability: opusCapability, PayloadType: opusPayloadType}
	vp8 := webrtc.RTPCodecParameters{RTPCodecCapability: vp8Capability, PayloadType: vp8PayloadType}
	if err := engine.RegisterCodec(opus, webrtc.RTPCodecTypeAudio); err != nil {
		return nil, fmt.Errorf("register Opus: %w", err)
	}
	if err := engine.RegisterCodec(webrtc.RTPCodecParameters{RTPCodecCapability: redCapability, PayloadType: redPayloadType}, webrtc.RTPCodecTypeAudio); err != nil {
		return nil, fmt.Errorf("register RED: %w", err)
	}
	if err := engine.RegisterCodec(vp8, webrtc.RTPCodecTypeVideo); err != nil {
		return nil, fmt.Errorf("register VP8: %w", err)
	}
	// Repairs travel over RTX in both directions, so a resend never looks like
	// fresh media to loss accounting and bandwidth probes can reuse it.
	rtx := webrtc.RTPCodecParameters{
		RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeRTX, ClockRate: 90000, SDPFmtpLine: fmt.Sprintf("apt=%d", vp8PayloadType)},
		PayloadType:        rtxPayloadType,
	}
	if err := engine.RegisterCodec(rtx, webrtc.RTPCodecTypeVideo); err != nil {
		return nil, fmt.Errorf("register RTX: %w", err)
	}
	// The node reads a microphone's audio level to keep a speaker's camera
	// longest under congestion, and forwards it so subscribers see who speaks.
	if err := engine.RegisterHeaderExtension(webrtc.RTPHeaderExtensionCapability{URI: sdp.AudioLevelURI}, webrtc.RTPCodecTypeAudio); err != nil {
		return nil, fmt.Errorf("register audio level header extension: %w", err)
	}
	for _, kind := range []webrtc.RTPCodecType{webrtc.RTPCodecTypeAudio, webrtc.RTPCodecTypeVideo} {
		if err := engine.RegisterHeaderExtension(webrtc.RTPHeaderExtensionCapability{URI: sdp.SDESMidURI}, kind); err != nil {
			return nil, fmt.Errorf("register MID header extension: %w", err)
		}
	}
	// A browser offers camera simulcast by RID. Negotiating the RID extension lets it
	// send; the node forwards only the first RID whose packets arrive until layer routing lands.
	if err := engine.RegisterHeaderExtension(webrtc.RTPHeaderExtensionCapability{URI: sdp.SDESRTPStreamIDURI}, webrtc.RTPCodecTypeVideo); err != nil {
		return nil, fmt.Errorf("register RID header extension: %w", err)
	}
	// A simulcast publisher signals no SSRCs, so its RTX streams name their layer
	// with the repaired RID. Without it the node drops every uplink repair.
	if err := engine.RegisterHeaderExtension(webrtc.RTPHeaderExtensionCapability{URI: sdp.SDESRepairRTPStreamIDURI}, webrtc.RTPCodecTypeVideo); err != nil {
		return nil, fmt.Errorf("register repaired RID header extension: %w", err)
	}

	registry := &interceptor.Registry{}
	if err := webrtc.ConfigureRTCPReports(registry); err != nil {
		return nil, fmt.Errorf("configure RTCP reports: %w", err)
	}
	// Publishers estimate their uplink from the node's transport-wide feedback.
	// This also negotiates the transport sequence extension the node writes on
	// egress for its own estimate of each subscriber.
	if err := webrtc.ConfigureTWCCSender(engine, registry); err != nil {
		return nil, fmt.Errorf("configure transport-wide feedback: %w", err)
	}

	settings := webrtc.SettingEngine{}
	settings.SetLite(true)
	networkTypes := []webrtc.NetworkType{webrtc.NetworkTypeUDP4}
	if tcpMux != nil {
		settings.SetICETCPMux(tcpMux)
		networkTypes = append(networkTypes, webrtc.NetworkTypeTCP4)
	}
	settings.SetNetworkTypes(networkTypes)
	settings.SetIncludeLoopbackCandidate(cfg.IncludeLoopback)
	settings.SetICETimeouts(5*time.Second, 15*time.Second, 2*time.Second)
	if len(cfg.AnnounceIPs) > 0 {
		settings.SetNAT1To1IPs(cfg.AnnounceIPs, webrtc.ICECandidateTypeHost)
	}
	if err := settings.SetAnsweringDTLSRole(webrtc.DTLSRoleServer); err != nil {
		return nil, fmt.Errorf("set DTLS answering role: %w", err)
	}
	return &peerFactory{engine: engine, registry: registry, settings: settings, fastPath: cfg.SRTPFastPath}, nil
}

// boundedBuffer replaces Pion's per-stream buffer, which allows 1 MB of RTP, with a smaller limit.
func boundedBuffer(packetType packetio.BufferPacketType, _ uint32) packetBuffer {
	buffer := packetBuffer{packetio.NewBuffer()}
	switch packetType {
	case packetio.RTPBufferPacket:
		buffer.SetLimitSize(rtpBufferLimit)
	case packetio.RTCPBufferPacket:
		buffer.SetLimitSize(rtcpBufferLimit)
	}
	return buffer
}

// packetBuffer adapts packetio.Buffer to the reader and writer shapes SRTP
// expects, the same adapter Pion uses for its default buffer.
type packetBuffer struct{ *packetio.Buffer }

func (b packetBuffer) Read(p []byte) (int, error) {
	n, _, err := b.Buffer.Read(p, nil)
	return n, err
}

func (b packetBuffer) Write(p []byte) (int, error) { return b.Buffer.Write(p, nil) }

func (b packetBuffer) ReadWithAttributes(p []byte, attributes packetio.Attributes) (int, packetio.Attributes, error) {
	return b.Buffer.Read(p, attributes)
}

func (b packetBuffer) WriteWithAttributes(p []byte, attributes packetio.Attributes) (int, error) {
	return b.Buffer.Write(p, attributes)
}

// feedbackBuffer is an RTCP stream buffer that also reads the transport-wide
// feedback written to it. A receiver addresses each report to the SSRC of the
// latest packet it got, which is the RTX SSRC while only probe padding flows,
// and Pion reads no RTCP for an RTX SSRC. SRTP writes each RTCP packet of a
// compound to the buffer of every stream it names, so the transport ignores the
// copies.
type feedbackBuffer struct {
	packetBuffer
	transport *transport
}

func (b feedbackBuffer) Write(p []byte) (int, error) {
	b.read(p)
	return b.packetBuffer.Write(p)
}

func (b feedbackBuffer) WriteWithAttributes(p []byte, attributes packetio.Attributes) (int, error) {
	b.read(p)
	return b.packetBuffer.WriteWithAttributes(p, attributes)
}

// read hands p to the transport when it is one transport-wide feedback report.
func (b feedbackBuffer) read(p []byte) {
	if len(p) < 4 || rtcp.PacketType(p[1]) != rtcp.TypeTransportSpecificFeedback || p[0]&0x1f != rtcp.FormatTCC {
		return
	}
	var report rtcp.TransportLayerCC
	if report.Unmarshal(p) == nil {
		b.transport.onFeedback(&report)
	}
}
