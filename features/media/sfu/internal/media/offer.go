package media

import (
	"fmt"
	"strings"

	"github.com/pion/sdp/v3"
	"github.com/pion/webrtc/v4"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// sectionHeadroom lets a session outlive closed tracks: Pion keeps a stopped
// transceiver for the life of the peer connection, so the total is bounded
// instead of recycled. A session at the limit refuses new tracks and the
// client replaces the connection.
const sectionHeadroom = 4

// offerSection is what the node needs to know about one media section of a client offer.
type offerSection struct {
	media       string // "audio" or "video"
	sending     bool   // the client sends in this section
	receiveOnly bool
	codecs      map[string]bool // lower-case encoding names from a=rtpmap
}

// supports reports whether the section offers the codec the node forwards for its media.
func (o offerSection) supports(kind webrtc.RTPCodecType) bool {
	if o.media != kind.String() {
		return false
	}
	if kind == webrtc.RTPCodecTypeAudio {
		return o.codecs["opus"]
	}
	return o.codecs["vp8"]
}

// parseOffer reads the media sections of an offer by MID, before any of it reaches the peer
// connection. Unparseable SDP is a plain error. A parseable offer the node must not apply
// wraps ErrInvalidRequest.
func parseOffer(raw string) (map[string]offerSection, error) {
	if len(raw) > protocol.MaxSDPBytes {
		return nil, Invalid("offer_too_large", "the offer is larger than %d bytes", protocol.MaxSDPBytes)
	}
	var description sdp.SessionDescription
	if err := description.Unmarshal([]byte(raw)); err != nil {
		return nil, fmt.Errorf("parse offer: %w", err)
	}
	sections := make(map[string]offerSection, len(description.MediaDescriptions))
	for _, media := range description.MediaDescriptions {
		kind := media.MediaName.Media
		if kind != "audio" && kind != "video" {
			return nil, Invalid("offer_section_unsupported", "the offer has a %q section; only audio and video are supported", kind)
		}
		mid, ok := media.Attribute(sdp.AttrKeyMID)
		if !ok || !protocol.IdentifierPattern.MatchString(mid) {
			return nil, Invalid("offer_mid_invalid", "every section of the offer needs a valid mid")
		}
		if _, repeated := sections[mid]; repeated {
			return nil, Invalid("offer_mid_repeated", "the offer repeats mid %q", mid)
		}
		sections[mid] = offerSection{media: kind, sending: sendsMedia(media), receiveOnly: receivesOnly(media), codecs: encodingNames(media)}
	}
	return sections, nil
}

// rejected reports whether the client turned the section down. Port 0 rejects a section unless it also says
// a=bundle-only: under max-bundle Firefox offers every section after the BUNDLE tag that way (RFC 8843 section 6),
// and Pion accepts it, so reading port 0 alone refused every Firefox camera publish.
func rejected(media *sdp.MediaDescription) bool {
	_, bundleOnly := media.Attribute("bundle-only")
	return media.MediaName.Port.Value == 0 && !bundleOnly
}

func receivesOnly(media *sdp.MediaDescription) bool {
	if rejected(media) {
		return false
	}
	receiveOnly := false
	for _, attribute := range media.Attributes {
		switch attribute.Key {
		case sdp.AttrKeySendOnly, sdp.AttrKeySendRecv, sdp.AttrKeyInactive:
			return false
		case sdp.AttrKeyRecvOnly:
			receiveOnly = true
		}
	}
	return receiveOnly
}

// sendsMedia reports whether the client sends in the section. A missing direction means sendrecv.
func sendsMedia(media *sdp.MediaDescription) bool {
	if rejected(media) {
		return false
	}
	for _, attribute := range media.Attributes {
		switch attribute.Key {
		case sdp.AttrKeyRecvOnly, sdp.AttrKeyInactive:
			return false
		}
	}
	return true
}

func encodingNames(media *sdp.MediaDescription) map[string]bool {
	names := map[string]bool{}
	for _, attribute := range media.Attributes {
		if attribute.Key != "rtpmap" {
			continue
		}
		_, encoding, found := strings.Cut(attribute.Value, " ")
		if !found {
			continue
		}
		name, _, _ := strings.Cut(encoding, "/")
		names[strings.ToLower(name)] = true
	}
	return names
}
