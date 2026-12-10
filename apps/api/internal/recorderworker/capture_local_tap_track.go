package recorderworker

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

func localTapSelector(track captureplane.PulledCaptureTrack) (protocol.CaptureTapTrackSelector, error) {
	selector := protocol.CaptureTapTrackSelector{Owner: track.OwnerReference.String(), Track: track.TrackReference.String()}
	switch track.Source {
	case captureplane.TrackSourceMicrophone:
		selector.Source = protocol.CaptureTapSourceMicrophone
	case captureplane.TrackSourceCamera:
		selector.Source = protocol.CaptureTapSourceCamera
	case captureplane.TrackSourceScreen:
		selector.Source = protocol.CaptureTapSourceScreen
	default:
		return selector, fmt.Errorf("%w: unsupported local tap source %q", ErrInvalidCaptureAttempt, track.Source)
	}
	switch track.Kind {
	case captureplane.TrackKindAudio:
		selector.Kind = protocol.CaptureTapKindAudio
	case captureplane.TrackKindVideo:
		selector.Kind = protocol.CaptureTapKindVideo
	default:
		return selector, fmt.Errorf("%w: unsupported local tap kind %q", ErrInvalidCaptureAttempt, track.Kind)
	}
	switch track.RequestedLayer {
	case captureplane.TrackLayerAuto, "":
		selector.Layer = protocol.CaptureTapLayerAuto
	case captureplane.TrackLayerHigh:
		selector.Layer = protocol.CaptureTapLayerHigh
	case captureplane.TrackLayerMedium:
		selector.Layer = protocol.CaptureTapLayerMedium
	case captureplane.TrackLayerLow:
		selector.Layer = protocol.CaptureTapLayerLow
	default:
		return selector, fmt.Errorf("%w: unsupported local tap layer %q", ErrInvalidCaptureAttempt, track.RequestedLayer)
	}
	return selector, nil
}
func (p *LocalTapPeer) WaitForTrack(ctx context.Context, mid captureplane.ProviderReference) (CaptureMediaTrack, error) {
	p.mu.Lock()
	track := p.byMID[mid.String()]
	p.mu.Unlock()
	if track == nil {
		return nil, fmt.Errorf("local capture tap MID %s is not registered", mid)
	}
	select {
	case <-track.boundCh:
		return track, nil
	default:
	}
	select {
	case <-track.boundCh:
		return track, nil
	case <-track.done:
		return nil, io.EOF
	case <-p.done:
		return nil, io.EOF
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}
func (p *LocalTapPeer) RequestKeyFrame(mid captureplane.ProviderReference) error {
	p.mu.Lock()
	track := p.byMID[mid.String()]
	var streamID uint32
	if track != nil {
		for id, candidate := range p.byStream {
			if candidate == track {
				streamID = id
				break
			}
		}
	}
	p.mu.Unlock()
	if streamID == 0 {
		return nil
	}
	frame, err := protocol.EncodeCaptureTapKeyframeRequest(protocol.CaptureTapKeyframeRequest{TapID: p.cfg.TapID, StreamID: streamID})
	if err != nil {
		return err
	}
	return p.writeControl(frame)
}
func (p *LocalTapPeer) Stats() LocalTapPeerStats {
	return LocalTapPeerStats{SFUDropped: p.sfuDropped.Load(), ReceiverDropped: p.receiverDropped.Load(), SequenceGapPackets: p.sequenceGapPackets.Load(), SequenceAccountingErrors: p.sequenceErrors.Load()}
}

// drainedForEOF reports whether a track may surface EOF, which only socket
// death causes. Every track waits until each packet it queued has been
// released by the capture writer, so the attempt's terminal gap starts after
// the last acknowledged frame on every track.
func (p *LocalTapPeer) drainedForEOF() bool {
	p.mu.Lock()
	closed := p.connClosed
	tracks := make([]*localTapTrack, 0, len(p.tracks))
	for _, track := range p.tracks {
		tracks = append(tracks, track)
	}
	p.mu.Unlock()
	if !closed {
		return true
	}
	for _, track := range tracks {
		track.releaseMu.Lock()
		pending := len(track.releases)
		track.releaseMu.Unlock()
		if pending != 0 {
			return false
		}
	}
	return true
}
func (p *LocalTapPeer) Error() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.readErr
}
func (p *LocalTapPeer) Close() error {
	p.closeOnce.Do(func() {
		frame, err := protocol.EncodeCaptureTapStop(protocol.CaptureTapStop{TapID: p.cfg.TapID})
		if err == nil {
			_ = p.writeControl(frame)
		}
		_ = p.conn.Close()
		<-p.done
	})
	return nil
}
func (p *LocalTapPeer) CreateLocalOffer(context.Context, ...captureplane.ProviderReference) (captureplane.Negotiation, error) {
	return captureplane.Negotiation{Requirement: captureplane.NegotiationNotRequired}, nil
}
func (p *LocalTapPeer) AnswerRemoteOffer(context.Context, captureplane.Negotiation) (captureplane.Description, error) {
	return captureplane.Description{}, nil
}
func (p *LocalTapPeer) ApplyRemoteAnswer(context.Context, captureplane.Negotiation) error { return nil }
func (p *LocalTapPeer) writeControl(frames ...[]byte) error {
	if len(frames) == 0 {
		return nil
	}
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	_ = p.conn.SetWriteDeadline(time.Now().Add(100 * time.Millisecond))
	defer p.conn.SetWriteDeadline(time.Time{})
	return protocol.WriteCaptureTapFrame(p.conn, frames...)
}
func (p *LocalTapPeer) read() {
	defer close(p.done)
	reader := protocol.NewCaptureTapFrameReader(p.conn)
	for {
		frameType, payload, err := reader.Read()
		if err != nil {
			p.mu.Lock()
			if !errors.Is(err, io.EOF) && !errors.Is(err, net.ErrClosed) {
				p.readErr = err
			} else {
				p.readErr = io.EOF
			}
			p.connClosed = true
			p.mu.Unlock()
			p.closeAll()
			return
		}
		switch frameType {
		case protocol.CaptureTapFrameTrackBegin:
			begin, err := protocol.DecodeCaptureTapTrackBegin(payload)
			if err != nil {
				continue
			}
			p.bindTrack(begin)
		case protocol.CaptureTapFrameMedia:
			media, err := protocol.DecodeCaptureTapMedia(payload)
			if err != nil {
				continue
			}
			p.media(media)
		case protocol.CaptureTapFrameTrackEnd:
			end, err := protocol.DecodeCaptureTapTrackEnd(payload)
			if err == nil {
				p.endTrack(end.StreamID)
			}
		}
	}
}
func (p *LocalTapPeer) bindTrack(begin protocol.CaptureTapTrackBegin) {
	key := localTapStreamKey{owner: begin.Owner, track: begin.Track}
	p.mu.Lock()
	track := p.tracks[key]
	if track != nil {
		p.byStream[begin.StreamID] = track
		track.sequenceInit = false
	}
	p.mu.Unlock()
	if track != nil {
		track.bind(begin)
	}
}
func (p *LocalTapPeer) media(media protocol.CaptureTapMedia) {
	p.mu.Lock()
	track := p.byStream[media.StreamID]
	p.mu.Unlock()
	if track == nil {
		return
	}
	if media.DroppedSinceLast > 0 {
		p.sfuDropped.Add(uint64(media.DroppedSinceLast))
	}
	p.accountSequence(track, media)
	if !track.enqueue(media, p.pool) {
		p.receiverDropped.Add(1)
	}
}

// accountSequence makes loss explicit at the receiver. DroppedSinceLast is the
// producer's accounting; the extended sequence itself is the independent truth.
// They must agree exactly. EOF after a crash is not a gap: unacknowledged frames
// were never part of the recording contract.
func (p *LocalTapPeer) accountSequence(track *localTapTrack, media protocol.CaptureTapMedia) {
	if !track.sequenceInit {
		track.sequenceInit = true
		track.lastSequence = media.ExtendedSequence
		return
	}
	if media.ExtendedSequence <= track.lastSequence {
		p.sequenceErrors.Add(1)
		return
	}
	missing := media.ExtendedSequence - track.lastSequence - 1
	track.lastSequence = media.ExtendedSequence
	reported := uint64(media.DroppedSinceLast)
	if missing != 0 {
		p.sequenceGapPackets.Add(missing)
	}
	if missing != reported {
		p.sequenceErrors.Add(1)
	}
}

// endTrack unbinds a stream the SFU ended. The track stays registered and
// idle, as a Pion track does when its publisher leaves: reads time out until
// the plan drops it or the publication returns with a new TrackBegin. Only
// socket death ends a track's reads, because one EOF stops the whole attempt.
func (p *LocalTapPeer) endTrack(streamID uint32) {
	p.mu.Lock()
	delete(p.byStream, streamID)
	p.mu.Unlock()
}
func (p *LocalTapPeer) closeAll() {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.closed = true
	tracks := make([]*localTapTrack, 0, len(p.tracks))
	for _, track := range p.tracks {
		tracks = append(tracks, track)
	}
	p.mu.Unlock()
	for _, track := range tracks {
		track.close()
	}
}
func localTapCodecName(codec byte) string {
	switch codec {
	case protocol.CaptureTapCodecOpus:
		return "opus"
	case protocol.CaptureTapCodecVP8:
		return "vp8"
	case protocol.CaptureTapCodecVP9:
		return "vp9"
	case protocol.CaptureTapCodecH264:
		return "h264"
	default:
		return "unknown"
	}
}
func localTapLayerName(layer byte) string {
	switch layer {
	case protocol.CaptureTapLayerHigh:
		return "high"
	case protocol.CaptureTapLayerMedium:
		return "medium"
	case protocol.CaptureTapLayerLow:
		return "low"
	default:
		return "auto"
	}
}
