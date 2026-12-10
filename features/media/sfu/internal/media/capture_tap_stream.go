package media

import (
	"time"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

func (c *captureTapConn) keyframe(request protocol.CaptureTapKeyframeRequest) {
	registration := c.registration(request.TapID)
	if registration == nil {
		return
	}
	registration.keyframe(request.StreamID)
}
func (c *captureTapConn) close() {
	c.closeOnce.Do(func() {
		c.mu.Lock()
		c.closed = true
		registrations := make([]*captureTapRegistration, 0, len(c.regs))
		for _, registration := range c.regs {
			registrations = append(registrations, registration)
		}
		c.regs = map[uint32]*captureTapRegistration{}
		c.mu.Unlock()
		for _, registration := range registrations {
			registration.close(false)
		}
		_ = c.writer.Close()
		_ = c.conn.Close()
		c.server.removeConn(c)
	})
}
func (r *captureTapRegistration) addTracks(tracks []protocol.CaptureTapTrackSelector) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return
	}
	for _, selector := range tracks {
		key := captureTapStreamKey{owner: selector.Owner, track: selector.Track}
		if r.streams[key] != nil {
			continue
		}
		streamID := r.conn.server.nextStream.Add(1)
		r.streams[key] = &captureTapStream{registration: r, selector: selector, streamID: streamID}
	}
}
func (r *captureTapRegistration) attach(pub *publication) {
	key := captureTapStreamKey{owner: pub.session.id, track: pub.name}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return
	}
	stream := r.streams[key]
	if stream == nil || stream.publication.Load() != nil {
		r.mu.Unlock()
		return
	}
	stream.publication.Store(pub)
	r.mu.Unlock()

	pub.addTapStream(stream)
	r.mu.Lock()
	closed := r.closed || stream.publication.Load() != pub
	r.mu.Unlock()
	if closed {
		pub.removeTapStream(stream)
		return
	}
	r.sendTrackBegin(stream, pub)
	if pub.video() {
		pub.requestKeyframes()
	}
}
func (r *captureTapRegistration) sendTrackBegin(stream *captureTapStream, pub *publication) {
	payloadType := uint8(0)
	ssrc := uint32(0)
	clockRate := uint32(48000)
	if pub.video() {
		clockRate = 90000
	}
	for index := range pub.layers {
		layer := pub.layers[index].Load()
		if layer == nil || !captureTapLayerMatches(stream.selector.Layer, pub.video(), layer.rid) {
			continue
		}
		ssrc = layer.ssrc
		clockRate = uint32(layer.clockRate)
		payloadType = uint8(layer.remote.PayloadType())
		break
	}
	frame, err := protocol.EncodeCaptureTapTrackBegin(protocol.CaptureTapTrackBegin{
		TapID: r.tapID, StreamID: stream.streamID, Owner: pub.session.id, Track: pub.name,
		Codec: captureTapCodec(pub), Source: captureTapSource(pub.source), Kind: captureTapKind(pub.kind), Layer: stream.selector.Layer,
		PayloadType: payloadType, ClockRate: clockRate, SSRC: ssrc,
	})
	if err == nil {
		r.conn.writer.EnqueueFrame(frame, true)
	}
}
func (r *captureTapRegistration) keyframe(streamID uint32) {
	r.mu.Lock()
	var stream *captureTapStream
	for _, candidate := range r.streams {
		if candidate.streamID == streamID {
			stream = candidate
			break
		}
	}
	r.mu.Unlock()
	if stream == nil {
		return
	}
	pub := stream.publication.Load()
	if pub == nil || !pub.video() {
		return
	}
	for index := range pub.layers {
		layer := pub.layers[index].Load()
		if layer != nil && captureTapLayerMatches(stream.selector.Layer, true, layer.rid) {
			pub.requestKeyframe(index)
		}
	}
}
func (r *captureTapRegistration) close(sendEnd bool) {
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return
	}
	r.closed = true
	type detached struct {
		stream *captureTapStream
		pub    *publication
	}
	detachedStreams := make([]detached, 0, len(r.streams))
	for _, stream := range r.streams {
		if pub := stream.publication.Swap(nil); pub != nil {
			detachedStreams = append(detachedStreams, detached{stream: stream, pub: pub})
		}
	}
	r.mu.Unlock()
	for _, item := range detachedStreams {
		item.pub.removeTapStream(item.stream)
		if sendEnd {
			item.stream.sendTrackEnd(item.pub, protocol.CaptureTapTrackEndTapStopped)
		}
	}
}
func (s *captureTapStream) matchesLayer(video bool, rid string) bool {
	return captureTapLayerMatches(s.selector.Layer, video, rid)
}
func (s *captureTapStream) forward(layer *ingressLayer, packet *rtpPacket, header *rtp.Header) {
	registration := s.registration
	pub := s.publication.Load()
	if pub == nil || !pub.authority.allows(packet.arrival, packet.arrival) {
		return
	}
	payload := packet.payload
	payloadType := header.PayloadType
	if packet.red {
		// WebRTC recorder capture negotiates plain Opus, so egress delivers only the
		// primary block. Match that contract rather than relabeling a RED payload as Opus.
		_, primary, _ := redLayout(payload)
		payload = payload[primary:]
		payloadType = opusPayloadType
	}
	media := &protocol.CaptureTapMedia{
		TapID: registration.tapID, StreamID: s.streamID,
		ExtendedSequence: packet.extSeq, Timestamp: packet.timestamp, SSRC: layer.ssrc,
		ArrivalUnixNano:  epoch.Add(time.Duration(packet.arrival)).UnixNano(),
		DroppedSinceLast: s.dropped.Swap(0), PayloadType: payloadType, Payload: payload,
	}
	if packet.marker {
		media.Flags |= protocol.CaptureTapMediaMarker
	}
	if packet.hasAudioLevel {
		media.Flags |= protocol.CaptureTapMediaHasAudioLevel
		media.AudioLevel = packet.audioLevel
	}
	if packet.hasVP8 && packet.vp8.keyframe {
		media.Flags |= protocol.CaptureTapMediaKeyframe
	}
	if !registration.conn.writer.EnqueueMedia(media) {
		s.dropped.Add(1)
	}
}
func (s *captureTapStream) closePublication(pub *publication) {
	if !s.publication.CompareAndSwap(pub, nil) {
		return
	}
	pub.removeTapStream(s)
	s.sendTrackEnd(pub, protocol.CaptureTapTrackEndPublicationClosed)
}
func (s *captureTapStream) sendTrackEnd(pub *publication, reason byte) {
	frame, err := protocol.EncodeCaptureTapTrackEnd(protocol.CaptureTapTrackEnd{TapID: s.registration.tapID, StreamID: s.streamID, Reason: reason})
	if err == nil {
		s.registration.conn.writer.EnqueueFrame(frame, true)
	}
}
func captureTapLayerMatches(request byte, video bool, rid string) bool {
	if !video {
		return true
	}
	// A video stream without RID is the publication's only and therefore highest layer.
	if rid == "" {
		return request == protocol.CaptureTapLayerAuto || request == protocol.CaptureTapLayerHigh
	}
	switch request {
	case protocol.CaptureTapLayerAuto, protocol.CaptureTapLayerHigh:
		return rid == "h"
	case protocol.CaptureTapLayerMedium:
		return rid == "m"
	case protocol.CaptureTapLayerLow:
		return rid == "l"
	default:
		return false
	}
}
func captureTapCodec(pub *publication) byte {
	if pub.video() {
		return protocol.CaptureTapCodecVP8
	}
	return protocol.CaptureTapCodecOpus
}
func captureTapSource(source string) byte {
	switch source {
	case "microphone":
		return protocol.CaptureTapSourceMicrophone
	case "camera":
		return protocol.CaptureTapSourceCamera
	case "screen":
		return protocol.CaptureTapSourceScreen
	case "screen_audio":
		return protocol.CaptureTapSourceScreenAudio
	default:
		return protocol.CaptureTapSourceUnknown
	}
}
func captureTapKind(kind webrtc.RTPCodecType) byte {
	if kind == webrtc.RTPCodecTypeVideo {
		return protocol.CaptureTapKindVideo
	}
	return protocol.CaptureTapKindAudio
}

// captureTapAttachSession is nil-safe so the hot publication path costs one
// branch when the tap is off.
func (n *Node) captureTapAttachSession(session *Session) {
	if n.captureTap != nil {
		n.captureTap.attachSession(session)
	}
}
func (n *Node) captureTapAttachPublication(pub *publication) {
	if n.captureTap != nil {
		n.captureTap.attachPublication(pub)
	}
}
