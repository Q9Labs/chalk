package tests

import (
	"strings"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

// Firefox, under the max-bundle policy the SDK sets, offers every m-section after the BUNDLE tag with port 0 and
// a=bundle-only (RFC 8843 section 6); Chrome and Pion offer port 9. The SFU read port 0 as a rejected section, so
// it refused Firefox's microphone and camera and the API answered the publish with 503 "media provider failed"
// (Episode 1b3b3f89, three failed joins on Windows Firefox that then joined at once from Chrome).
func TestAFirefoxBundleOnlyOfferPublishes(t *testing.T) {
	svc := startService(t, newAuthority(t, "chalk test CA"))
	svc.grantSources(t, scopeA)
	publisherConn := svc.createSession(t, "create-firefox-publisher", scopeA)
	publisher := publishKnownMediaWithSDP(t, svc, publisherConn, scopeA, sdpEdits{offer: firefoxBundleOnly})
	defer publisher.stop()

	listenerConn := svc.createSession(t, "create-listener", scopeB)
	_, received := subscribeKnownMedia(t, svc, listenerConn, scopeB, publisherConn)
	eventually(t, "the Firefox publisher's audio and video at a listener", 5*time.Second, func() bool {
		return received.count(webrtc.RTPCodecTypeAudio) > 0 && received.count(webrtc.RTPCodecTypeVideo) > 0
	})
}

// firefoxBundleOnly rewrites an offer the way Firefox writes it: each m-section but the first gets port 0 and
// a=bundle-only.
func firefoxBundleOnly(sdp string) string {
	lines := strings.Split(strings.TrimSuffix(sdp, "\r\n"), "\r\n")
	out := make([]string, 0, len(lines)+4)
	sections := 0
	for _, line := range lines {
		if strings.HasPrefix(line, "m=") {
			sections++
			if sections > 2 {
				out = append(out, "a=bundle-only")
			}
			if sections > 1 {
				fields := strings.Fields(line)
				fields[1] = "0"
				line = strings.Join(fields, " ")
			}
		}
		out = append(out, line)
	}
	if sections > 1 {
		out = append(out, "a=bundle-only")
	}
	return strings.Join(out, "\r\n") + "\r\n"
}
