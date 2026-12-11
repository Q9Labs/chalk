package media

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"github.com/pion/webrtc/v4"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

func classifyTracks(request protocol.TracksRequest) (local bool, err error) {
	description := request.SessionDescription
	if len(request.Tracks) == 0 && description != nil && description.Type == "offer" && description.SDP != "" {
		// A push of no tracks renegotiates the connection, as an ICE restart does.
		return true, nil
	}
	if len(request.Tracks) == 0 || len(request.Tracks) > protocol.MaxTracksPerRequest {
		return false, Invalid("tracks_count", "a request carries 1 to %d tracks", protocol.MaxTracksPerRequest)
	}
	for index, track := range request.Tracks {
		if track.TrackName == "" {
			return false, Invalid("track_invalid", "tracks[%d].trackName is required", index)
		}
		if index == 0 {
			local = track.Location == protocol.LocationLocal
		}
		want := protocol.LocationRemote
		if local {
			want = protocol.LocationLocal
		}
		if track.Location != want {
			return false, Invalid("track_invalid", "tracks[%d].location must be %q; a request is all local or all remote", index, want)
		}
		if local && (track.Mid == "" || !validSource(track.Source)) {
			return false, Invalid("track_invalid", "tracks[%d] needs a mid and a source of microphone, camera, screen or screen_audio", index)
		}
		if !local && track.SessionID == "" {
			return false, Invalid("track_invalid", "tracks[%d].sessionId is required for a remote track", index)
		}
	}
	switch {
	case local && (description == nil || description.Type != "offer" || description.SDP == ""):
		return false, Invalid("sdp_missing", "a push needs an offer")
	case !local && description != nil:
		return false, Invalid("sdp_unexpected", "a pull carries no SDP; the server offers")
	}
	return local, nil
}

func validSource(source string) bool {
	return slices.Contains([]string{"microphone", "camera", "screen", "screen_audio"}, source)
}

func (s *Session) push(ctx context.Context, request protocol.TracksRequest) (protocol.TracksResponse, error) {
	sections, existing, err := s.checkOffer(request)
	if err != nil {
		if errors.Is(err, ErrInvalidRequest) || errors.Is(err, ErrCapacityExceeded) {
			return protocol.TracksResponse{}, err
		}
		return protocol.TracksResponse{}, s.failNegotiation(stepReadOffer, err)
	}
	if err := s.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: request.SessionDescription.SDP}); err != nil {
		return protocol.TracksResponse{}, s.failNegotiation(stepApplyOffer, err)
	}
	var response protocol.TracksResponse
	var refused []*webrtc.RTPTransceiver
	named := make(map[string]bool, len(request.Tracks))
	s.mu.Lock()
	// A Close that ran while the offer was applied has already released this session's
	// publications, so a publication registered now, and its screen claim, would never be released.
	if s.closed {
		s.mu.Unlock()
		return protocol.TracksResponse{}, ErrSessionGone
	}
	for _, track := range request.Tracks {
		if named[track.Mid] {
			response.TrackErrors = append(response.TrackErrors, protocol.TrackError{TrackName: track.TrackName, Code: protocol.TrackCodeDuplicate, Message: "the request names this mid twice"})
			continue
		}
		named[track.Mid] = true
		transceiver, code, message := s.registerPublication(track, sections)
		if code != "" {
			response.TrackErrors = append(response.TrackErrors, protocol.TrackError{TrackName: track.TrackName, Code: code, Message: message})
			if transceiver != nil && !existing[track.Mid] && s.published[track.Mid] == nil {
				refused = append(refused, transceiver)
				// A stopped transceiver never receives again, so a retry must use a new section.
				s.retired[track.Mid] = true
			}
			continue
		}
		response.Tracks = append(response.Tracks, protocol.Track{Location: protocol.LocationLocal, Mid: track.Mid, TrackName: track.TrackName, Source: track.Source})
	}
	s.mu.Unlock()
	s.node.captureTapAttachSession(s)
	// Pion has already created a transceiver for each refused section. Stop it so it carries
	// no media, and the answer marks the section inactive.
	for _, transceiver := range refused {
		if err := transceiver.Stop(); err != nil {
			s.node.log.Warn("stop refused section", "connection_id", s.id, "error", err)
		}
	}

	answer, err := s.pc.CreateAnswer(nil)
	if err == nil {
		err = s.pc.SetLocalDescription(answer)
	}
	if err != nil {
		return protocol.TracksResponse{}, s.failNegotiation(stepAnswerOffer, err)
	}
	description, err := s.completeLocalDescription(ctx)
	if err != nil {
		return protocol.TracksResponse{}, s.failNegotiation(stepGatherICE, err)
	}
	response.SessionDescription = description
	return response, nil
}

// checkOffer bounds the offer before Pion sees it: its size, and the sections it adds. Every
// new section must belong to a track of the request, except for a listener establishing
// its transport with one receive-only audio section. Both offers fit the section limit.
func (s *Session) checkOffer(request protocol.TracksRequest) (map[string]offerSection, map[string]bool, error) {
	sections, err := parseOffer(request.SessionDescription.SDP)
	if err != nil {
		return nil, nil, err
	}
	named := make(map[string]bool, len(request.Tracks))
	for _, track := range request.Tracks {
		named[track.Mid] = true
	}
	transceivers := s.pc.GetTransceivers()
	existing := make(map[string]bool, len(transceivers))
	for _, transceiver := range transceivers {
		existing[transceiver.Mid()] = true
	}
	added := 0
	for mid, section := range sections {
		if existing[mid] {
			continue
		}
		initialListener := len(existing) == 0 && len(sections) == 1 && len(request.Tracks) == 0 && section.media == "audio" && section.receiveOnly
		if !named[mid] && !initialListener {
			return nil, nil, Invalid("offer_section_unnamed", "the offer has a section that no track of the request names")
		}
		added++
	}
	if len(transceivers)+added > s.transceiverLimit() {
		return nil, nil, fmt.Errorf("%w: too many media sections on this connection", ErrCapacityExceeded)
	}
	if err := s.checkPublicationCapacity(request.Tracks); err != nil {
		return nil, nil, err
	}
	return sections, existing, nil
}

func (s *Session) checkPublicationCapacity(tracks []protocol.Track) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	fresh := make(map[string]bool, len(tracks))
	for _, track := range tracks {
		if s.published[track.Mid] == nil && s.publishedByName(track.TrackName) == nil {
			fresh[track.Mid] = true
		}
	}
	if len(s.published)+len(fresh) > s.node.cfg.MaxPublishedPerSession {
		return fmt.Errorf("%w: too many published tracks", ErrCapacityExceeded)
	}
	return nil
}

// transceiverLimit is the most media sections one connection may ever hold.
func (s *Session) transceiverLimit() int {
	return sectionHeadroom * (s.node.cfg.MaxPublishedPerSession + s.subscriptionLimit())
}

// registerPublication records one pushed track. The caller holds s.mu. It returns the
// section's transceiver and a track error code when the track cannot be published.
func (s *Session) registerPublication(track protocol.Track, sections map[string]offerSection) (*webrtc.RTPTransceiver, string, string) {
	transceiver := s.receiveTransceiver(track.Mid)
	section, offered := sections[track.Mid]
	if transceiver == nil || !offered || !section.sending {
		return transceiver, protocol.TrackCodeInvalid, "mid is not a sending section of the offer"
	}
	if !section.supports(transceiver.Kind()) {
		return transceiver, protocol.TrackCodeInvalid, "the section does not offer a supported codec: Opus for audio, VP8 for video"
	}
	if s.retired[track.Mid] {
		return transceiver, protocol.TrackCodeInvalid, "mid was closed; publish on a new section"
	}
	if s.published[track.Mid] != nil || s.publishedByName(track.TrackName) != nil {
		return transceiver, protocol.TrackCodeDuplicate, "mid or track name is already published"
	}
	if transceiver.Kind() == webrtc.RTPCodecTypeVideo && track.Source != sourceScreen && s.cameras() >= s.node.cfg.CamerasPerParticipant {
		s.node.refuseCamera(s)
		return transceiver, protocol.TrackCodeLimitExceeded, "the Participant already publishes the cameras this node reserves for"
	}
	pub, err := newPublication(s, track, transceiver.Kind())
	if err != nil {
		return transceiver, protocol.TrackCodeLimitExceeded, "the node's source table is full"
	}
	if track.Source == sourceScreen {
		if code, message := s.node.claimScreen(s); code != "" {
			return transceiver, code, message
		}
	}
	s.published[track.Mid] = pub
	if err := preferPublisherAudio(transceiver, track.Source); err != nil {
		s.node.log.Warn("prefer publisher audio", "connection_id", s.id, "mid", track.Mid, "error", err)
	}
	return transceiver, "", ""
}

// cameras counts the session's camera publications. The caller holds s.mu.
func (s *Session) cameras() int {
	count := 0
	for _, pub := range s.published {
		if pub.video() && pub.source != sourceScreen {
			count++
		}
	}
	return count
}

// receiveTransceiver finds the section where the client sends to the SFU.
func (s *Session) receiveTransceiver(mid string) *webrtc.RTPTransceiver {
	for _, transceiver := range s.pc.GetTransceivers() {
		if transceiver.Mid() == mid && transceiver.Direction() == webrtc.RTPTransceiverDirectionRecvonly {
			return transceiver
		}
	}
	return nil
}

// publishedByName returns the live publication with that name. The caller holds s.mu.
func (s *Session) publishedByName(name string) *publication {
	for _, pub := range s.published {
		if pub.name == name {
			return pub
		}
	}
	return nil
}

func (s *Session) publication(name string) *publication {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.publishedByName(name)
}
