package tests

import (
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"

	"github.com/q9labs/chalk/features/media/sfu/internal/config"
)

// A node with several UDP shards pins each session to the shard with the fewest, and its ICE
// candidates name that shard's port. Media crosses shards: the publisher's packets arrive on one
// socket and leave for the subscriber from another.
func TestShardedNodeForwardsAcrossShards(t *testing.T) {
	ca := newAuthority(t, "chalk test CA")
	svc := startService(t, ca, func(cfg *config.Config) { cfg.UDPShards = 2 })
	svc.grantSources(t, scopeA, scopeB)
	ports := svc.server.UDPPorts()
	if len(ports) != 2 || ports[0] == ports[1] {
		t.Fatalf("UDP ports %v, want two distinct ones", ports)
	}

	connA := svc.createSession(t, op(), scopeA)
	connB := svc.createSession(t, op(), scopeB)
	alice := publishKnownMedia(t, svc, connA, scopeA)
	defer alice.stop()
	bob, received := subscribeKnownMedia(t, svc, connB, scopeB, connA)
	eventually(t, "30 audio and 30 video packets", 20*time.Second, func() bool {
		return received.count(webrtc.RTPCodecTypeAudio) >= 30 && received.count(webrtc.RTPCodecTypeVideo) >= 30
	})
	assertKnownStream(t, "audio", received.snapshot(webrtc.RTPCodecTypeAudio), 'a')
	assertKnownStream(t, "video", received.snapshot(webrtc.RTPCodecTypeVideo), 'v')

	publisherPorts, subscriberPorts := candidatePorts(alice.peer.pc.RemoteDescription().SDP), candidatePorts(bob.pc.RemoteDescription().SDP)
	if len(publisherPorts) != 1 || len(subscriberPorts) != 1 || publisherPorts[0] == subscriberPorts[0] ||
		!slices.Contains(ports, publisherPorts[0]) || !slices.Contains(ports, subscriberPorts[0]) {
		t.Fatalf("publisher candidates on %v and subscriber candidates on %v, want one shard port each of %v", publisherPorts, subscriberPorts, ports)
	}
}

// candidatePorts are the distinct ports of the UDP candidates in an SDP.
func candidatePorts(sdp string) []int {
	var ports []int
	for line := range strings.SplitSeq(sdp, "\n") {
		fields := strings.Fields(strings.TrimPrefix(strings.TrimSpace(line), "a=candidate:"))
		if !strings.HasPrefix(strings.TrimSpace(line), "a=candidate:") || len(fields) < 6 || !strings.EqualFold(fields[2], "udp") {
			continue
		}
		if port, err := strconv.Atoi(fields[5]); err == nil && !slices.Contains(ports, port) {
			ports = append(ports, port)
		}
	}
	return ports
}
