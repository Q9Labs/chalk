package tests

import (
	"testing"

	"github.com/pion/webrtc/v4"

	"github.com/q9labs/chalk/features/media/sfu/internal/config"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// cameraPublisher is one Participant's connection that publishes cameras and microphones on new sections.
type cameraPublisher struct {
	svc  *service
	peer *peer
	conn string
}

// publish adds a section for a new track of source and pushes it, then applies the node's answer,
// so the next publish negotiates on top of it as the SDK does. It returns the section's MID and
// the push response.
func (p *cameraPublisher) publish(t *testing.T, name, source string) (string, protocol.TracksResponse) {
	t.Helper()
	codec := webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP8, ClockRate: 90000}
	if source == "microphone" {
		codec = webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}
	}
	track, err := webrtc.NewTrackLocalStaticRTP(codec, name, scopeA.ParticipantID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p.peer.pc.AddTrack(track); err != nil {
		t.Fatal(err)
	}
	offer, err := p.peer.pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	description := p.peer.complete(t, offer)
	mid := p.peer.mid(t, track)
	var pushed protocol.TracksResponse
	p.svc.mustCall(t, "/v1/sessions/"+p.conn+"/tracks", protocol.TracksRequest{OperationID: op(), Scope: scopeA, SessionDescription: &description,
		Tracks: []protocol.Track{{Location: protocol.LocationLocal, Mid: mid, TrackName: name, Source: source}},
	}, &pushed)
	if pushed.SessionDescription == nil {
		t.Fatalf("push of %s carried no answer: %+v", name, pushed)
	}
	if err := p.peer.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: pushed.SessionDescription.SDP}); err != nil {
		t.Fatal(err)
	}
	return mid, pushed
}

func (p *cameraPublisher) hold(t *testing.T, mid, name string, paused bool) {
	t.Helper()
	var updated protocol.TracksResponse
	p.svc.mustCall(t, "/v1/sessions/"+p.conn+"/tracks/update", protocol.UpdateTracksRequest{OperationID: op(), Scope: scopeA,
		Tracks: []protocol.Track{{Location: protocol.LocationLocal, Mid: mid, TrackName: name, Paused: paused}},
	}, &updated)
	if len(updated.TrackErrors) != 0 {
		t.Fatalf("hold %s paused=%v: %+v", name, paused, updated.TrackErrors)
	}
}

func (p *cameraPublisher) published(t *testing.T) map[string]bool {
	t.Helper()
	names := map[string]bool{}
	for _, track := range p.svc.inspect(t, p.conn, scopeA) {
		if track.Location == protocol.LocationLocal {
			names[track.TrackName] = true
		}
	}
	return names
}

func accepted(t *testing.T, what string, pushed protocol.TracksResponse) {
	t.Helper()
	if len(pushed.TrackErrors) != 0 || len(pushed.Tracks) != 1 {
		t.Fatalf("%s: want accepted, got %+v", what, pushed)
	}
}

func refusedForCameras(t *testing.T, what string, pushed protocol.TracksResponse) {
	t.Helper()
	if len(pushed.TrackErrors) != 1 || pushed.TrackErrors[0].Code != protocol.TrackCodeLimitExceeded {
		t.Fatalf("%s: want one %s track error, got %+v", what, protocol.TrackCodeLimitExceeded, pushed)
	}
}

// A node reserves one camera per Participant, because nothing in Chalk publishes a second: a
// device switch replaces the track on the same section and never reaches the node. Every way
// the SDK republishes a camera must still work at that limit: a mute holds the publication and
// the unmute resumes it, and a republish (after a failed resume, a lost publication or a user
// toggle that could not hold) closes the old camera before it pushes the new one. A second live
// or held camera is refused with limit_exceeded, which leaves the first camera and the session
// working, and a screen share is not a camera.
func TestOneCameraPerParticipantKeepsEveryRepublishWorking(t *testing.T) {
	svc := startService(t, newAuthority(t, "chalk test CA"), func(cfg *config.Config) { cfg.CamerasPerParticipant = 1 })
	svc.grantSources(t, scopeA)
	alice := &cameraPublisher{svc: svc, peer: newPeer(t), conn: svc.createSession(t, op(), scopeA)}

	first, pushed := alice.publish(t, "camera-1", "camera")
	accepted(t, "the first camera", pushed)

	_, pushed = alice.publish(t, "camera-2", "camera")
	refusedForCameras(t, "a second camera while the first is live", pushed)

	alice.hold(t, first, "camera-1", true)
	_, pushed = alice.publish(t, "camera-3", "camera")
	refusedForCameras(t, "a new camera while the first is held", pushed)
	alice.hold(t, first, "camera-1", false)

	_, pushed = alice.publish(t, "screen-1", "screen")
	accepted(t, "a screen share next to the camera", pushed)

	var closed protocol.CloseTracksResponse
	svc.mustCall(t, "/v1/sessions/"+alice.conn+"/tracks/close", protocol.CloseTracksRequest{OperationID: op(), Scope: scopeA, Force: true, Tracks: []protocol.CloseTrack{{Mid: first}}}, &closed)
	if len(closed.Tracks) != 1 || closed.Tracks[0].AlreadyClosed {
		t.Fatalf("close of the first camera: %+v", closed)
	}
	_, pushed = alice.publish(t, "camera-4", "camera")
	accepted(t, "a camera republished after the old one closed", pushed)

	got := alice.published(t)
	want := map[string]bool{"camera-4": true, "screen-1": true}
	if len(got) != len(want) || !got["camera-4"] || !got["screen-1"] {
		t.Fatalf("published tracks = %v, want %v", got, want)
	}
}
