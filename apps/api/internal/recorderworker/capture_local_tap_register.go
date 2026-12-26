package recorderworker

import (
	"fmt"
	"io"
	"sort"

	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// RegisterTracks makes tracks the tap's whole selection, as the Pion peer
// does. New tracks are started; tracks that left the set or changed (a new
// layer, a new Participant generation) are released, so the SFU stops
// forwarding them and a later start announces them again. A released track
// only goes quiet: the attempt has already dropped it and cancels its reader.
func (p *LocalTapPeer) RegisterTracks(tracks []captureplane.PulledCaptureTrack) error {
	wanted := make(map[localTapStreamKey]*localTapTrack, len(tracks))
	for _, pulled := range tracks {
		track, err := p.newTrack(pulled)
		if err != nil {
			return err
		}
		key := localTapStreamKey{owner: track.selector.Owner, track: track.selector.Track}
		if wanted[key] != nil {
			return fmt.Errorf("%w: local capture tap track %s/%s is registered twice", ErrInvalidCaptureAttempt, key.owner, key.track)
		}
		wanted[key] = track
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return io.EOF
	}
	var started, released []protocol.CaptureTapTrackSelector
	for key, current := range p.tracks {
		if next := wanted[key]; next != nil && next.capture == current.capture {
			continue
		}
		released = append(released, current.selector)
		p.forgetLocked(key, current)
	}
	for key, track := range wanted {
		if p.tracks[key] != nil {
			continue
		}
		p.tracks[key] = track
		p.byMID[track.capture.MID.String()] = track
		started = append(started, track.selector)
	}
	p.mu.Unlock()
	frames, err := p.selectionFrames(released, started)
	if err != nil {
		return err
	}
	return p.writeControl(frames...)
}
func (p *LocalTapPeer) newTrack(pulled captureplane.PulledCaptureTrack) (*localTapTrack, error) {
	selector, err := localTapSelector(pulled)
	if err != nil {
		return nil, err
	}
	queueSize := p.cfg.QueuePackets
	if queueSize <= 0 {
		queueSize = localTapQueuePackets
	}
	return &localTapTrack{
		peer: p, capture: pulled, selector: selector, startedCh: make(chan struct{}), done: make(chan struct{}),
		queue: make(chan localTapPacket, queueSize), releases: map[*rtp.Packet]*localTapBuffer{}, reports: make(chan *rtcp.SenderReport, 4),
	}, nil
}

// forgetLocked drops every route to a released track, so its stream's late
// media and TrackEnd find nothing, and gives its unread packets back.
func (p *LocalTapPeer) forgetLocked(key localTapStreamKey, track *localTapTrack) {
	delete(p.tracks, key)
	if p.byMID[track.capture.MID.String()] == track {
		delete(p.byMID, track.capture.MID.String())
	}
	for streamID, candidate := range p.byStream {
		if candidate == track {
			delete(p.byStream, streamID)
		}
	}
	track.retire()
}

// selectionFrames encodes releases before starts, so a track that changed
// layer is released and started again in that order.
func (p *LocalTapPeer) selectionFrames(released, started []protocol.CaptureTapTrackSelector) ([][]byte, error) {
	var frames [][]byte
	if len(released) > 0 {
		encoded, err := protocol.EncodeCaptureTapRelease(protocol.CaptureTapRelease(p.selection(released)))
		if err != nil {
			return nil, err
		}
		frames = append(frames, encoded...)
	}
	if len(started) > 0 {
		encoded, err := protocol.EncodeCaptureTapStart(p.selection(started))
		if err != nil {
			return nil, err
		}
		frames = append(frames, encoded...)
	}
	return frames, nil
}
func (p *LocalTapPeer) selection(tracks []protocol.CaptureTapTrackSelector) protocol.CaptureTapStart {
	sort.Slice(tracks, func(i, j int) bool {
		if tracks[i].Owner != tracks[j].Owner {
			return tracks[i].Owner < tracks[j].Owner
		}
		return tracks[i].Track < tracks[j].Track
	})
	return protocol.CaptureTapStart{TapID: p.cfg.TapID, TenantID: p.cfg.TenantID, EpisodeID: p.cfg.EpisodeID, Tracks: tracks}
}
