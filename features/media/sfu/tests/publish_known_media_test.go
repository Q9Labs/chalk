package tests

import (
	"context"
	"testing"

	"github.com/pion/webrtc/v4"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// publishKnownMedia pushes a microphone and a camera track on connection conn and starts
// sending known RTP on both, as the SDK does.
func publishKnownMedia(t *testing.T, svc *service, conn string, scope protocol.Scope, configure ...func(*webrtc.SettingEngine)) *publication {
	t.Helper()
	return publishKnownMediaWithSDP(t, svc, conn, scope, sdpEdits{}, configure...)
}

// sdpEdits rewrites what one side sends, to stand for a browser whose SDP differs from Pion's.
type sdpEdits struct {
	offer, answer func(string) string
}

func publishKnownMediaWithSDP(t *testing.T, svc *service, conn string, scope protocol.Scope, edits sdpEdits, configure ...func(*webrtc.SettingEngine)) *publication {
	t.Helper()
	alice := newPeer(t, configure...)
	audio, err := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}, "mic", scope.ParticipantID)
	if err != nil {
		t.Fatal(err)
	}
	video, err := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP8, ClockRate: 90000}, "cam", scope.ParticipantID)
	if err != nil {
		t.Fatal(err)
	}
	for _, track := range []*webrtc.TrackLocalStaticRTP{audio, video} {
		if _, err := alice.pc.AddTrack(track); err != nil {
			t.Fatal(err)
		}
	}
	offer, err := alice.pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	pushOffer := alice.complete(t, offer)
	if edits.offer != nil {
		pushOffer.SDP = edits.offer(pushOffer.SDP)
	}
	audioMid, videoMid := alice.mid(t, audio), alice.mid(t, video)

	var pushed protocol.TracksResponse
	svc.mustCall(t, "/v1/sessions/"+conn+"/tracks", protocol.TracksRequest{OperationID: op(),
		Scope:              scope,
		SessionDescription: &pushOffer,
		Tracks: []protocol.Track{
			{Location: protocol.LocationLocal, Mid: audioMid, TrackName: audioName, Source: "microphone"},
			{Location: protocol.LocationLocal, Mid: videoMid, TrackName: videoName, Source: "camera"},
		},
	}, &pushed)
	if pushed.SessionDescription == nil || pushed.SessionDescription.Type != "answer" || len(pushed.Tracks) != 2 || len(pushed.TrackErrors) != 0 {
		t.Fatalf("push response: %+v", pushed)
	}
	sdp := pushed.SessionDescription.SDP
	if edits.answer != nil {
		sdp = edits.answer(sdp)
	}
	if err := alice.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: sdp}); err != nil {
		t.Fatal(err)
	}

	sendCtx, stopSending := context.WithCancel(context.Background())
	pub := &publication{peer: alice, audio: audio, video: video, audioMid: audioMid, videoMid: videoMid, stopSending: stopSending}
	sendLoop(sendCtx, audio, 'a', 111, &pub.audioSent, &pub.senders)
	sendLoop(sendCtx, video, 'v', 96, &pub.videoSent, &pub.senders)
	return pub
}
