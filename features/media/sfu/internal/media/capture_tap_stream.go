package media

import (
	"time"

	"github.com/pion/rtp"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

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

// attach announces the stream before it joins the publication's forwarding
// set, so live ingress cannot put a media frame ahead of its TrackBegin.
func (r *captureTapRegistration) attach(pub *publication) {
	key := captureTapStreamKey{owner: pub.session.id, track: pub.name}
	r.mu.Lock()
	stream := r.streams[key]
	if r.closed || stream == nil || !stream.publication.CompareAndSwap(nil, pub) {
		r.mu.Unlock()
		return
	}
	r.mu.Unlock()
	if !stream.begin(pub) {
		stream.publication.CompareAndSwap(pub, nil)
		return
	}
	pub.addTapStream(stream)
	if stream.publication.Load() != pub {
		// Stop or release detached the stream while it joined and already ended it.
		pub.removeTapStream(stream)
		return
	}
	if pub.video() {
		pub.requestKeyframes()
	}
}

// sendTrackBegin announces the stream and returns the SSRC it named.
func (r *captureTapRegistration) sendTrackBegin(stream *captureTapStream, pub *publication) (uint32, bool) {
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
	return ssrc, err == nil && r.conn.writer.EnqueueFrame(frame, true)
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
	if stream.selector.Layer == protocol.CaptureTapLayerAuto {
		pub.requestKeyframe(pub.captureTapTarget(monotonic()))
		return
	}
	for index := range pub.layers {
		layer := pub.layers[index].Load()
		if layer != nil && captureTapLayerMatches(stream.selector.Layer, true, layer.rid) {
			pub.requestKeyframe(index)
		}
	}
}

type captureTapDetached struct {
	stream *captureTapStream
	pub    *publication
}

func (r *captureTapRegistration) close(sendEnd bool) {
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return
	}
	r.closed = true
	detached := make([]captureTapDetached, 0, len(r.streams))
	for _, stream := range r.streams {
		if pub := stream.publication.Swap(nil); pub != nil {
			detached = append(detached, captureTapDetached{stream: stream, pub: pub})
		}
	}
	r.mu.Unlock()
	for _, item := range detached {
		item.pub.removeTapStream(item.stream)
		if sendEnd {
			item.stream.end(item.pub, protocol.CaptureTapTrackEndTapStopped)
		} else {
			item.stream.end(item.pub, 0)
		}
	}
}

// release forgets the named streams, so a later start for the same track gets
// a new stream and a new TrackBegin.
func (r *captureTapRegistration) release(tracks []protocol.CaptureTapTrackSelector) {
	r.mu.Lock()
	detached := make([]captureTapDetached, 0, len(tracks))
	for _, selector := range tracks {
		key := captureTapStreamKey{owner: selector.Owner, track: selector.Track}
		stream := r.streams[key]
		if stream == nil {
			continue
		}
		delete(r.streams, key)
		if pub := stream.publication.Swap(nil); pub != nil {
			detached = append(detached, captureTapDetached{stream: stream, pub: pub})
		}
	}
	r.mu.Unlock()
	for _, item := range detached {
		item.pub.removeTapStream(item.stream)
		item.stream.end(item.pub, protocol.CaptureTapTrackEndReleased)
	}
}
func (s *captureTapStream) matchesLayer(video bool, rid string) bool {
	return captureTapLayerMatches(s.selector.Layer, video, rid)
}
func (s *captureTapStream) forward(pub *publication, layer *ingressLayer, packet *rtpPacket, header *rtp.Header) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.live != pub || !pub.authority.allows(packet.arrival, packet.arrival) {
		return
	}
	registration := s.registration
	media := &protocol.CaptureTapMedia{
		TapID: registration.tapID, StreamID: s.streamID,
		ExtendedSequence: packet.extSeq, Timestamp: packet.timestamp, SSRC: layer.ssrc,
		// Against the wall now, not at the node's start: the recorder compares it with its own clock.
		ArrivalUnixNano: time.Now().Add(time.Duration(packet.arrival - monotonic())).UnixNano(),
		PayloadType:     header.PayloadType, Payload: packet.payload,
	}
	if !s.follow.route(pub, layer, packet, media) {
		return
	}
	if packet.red {
		// WebRTC recorder capture negotiates plain Opus, so egress delivers only the
		// primary block. Match that contract rather than relabeling a RED payload as Opus.
		_, primary, _ := redLayout(media.Payload)
		media.Payload = media.Payload[primary:]
		media.PayloadType = opusPayloadType
	}
	// Read the drops only for a frame that goes out, so a packet the stream skips loses none.
	media.DroppedSinceLast = s.dropped.Swap(0)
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
		// The refused frame also carried the earlier drops; keep them for the next one.
		s.dropped.Add(1 + media.DroppedSinceLast)
	}
}
func (s *captureTapStream) closePublication(pub *publication) {
	if !s.publication.CompareAndSwap(pub, nil) {
		return
	}
	pub.removeTapStream(s)
	s.end(pub, protocol.CaptureTapTrackEndPublicationClosed)
}
func (s *captureTapStream) begin(pub *publication) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.publication.Load() != pub {
		return false
	}
	ssrc, ok := s.registration.sendTrackBegin(s, pub)
	if !ok {
		return false
	}
	s.dropped.Store(0)
	s.live = pub
	s.follow = &captureTapFollow{auto: pub.video() && s.selector.Layer == protocol.CaptureTapLayerAuto, resumes: pub.resumes.Load(), ssrc: ssrc}
	return true
}

// end waits for an in-flight forward of pub, then sends TrackEnd with reason
// unless reason is zero (the connection is gone and nobody would read it).
func (s *captureTapStream) end(pub *publication, reason byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.live != pub {
		return
	}
	s.live = nil
	if reason == 0 {
		return
	}
	frame, err := protocol.EncodeCaptureTapTrackEnd(protocol.CaptureTapTrackEnd{TapID: s.registration.tapID, StreamID: s.streamID, Reason: reason})
	if err == nil {
		s.registration.conn.writer.EnqueueFrame(frame, true)
	}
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
