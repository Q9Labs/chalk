package tests

import (
	"math/rand/v2"
	"testing"
	"time"

	"github.com/pion/sdp/v3"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

const (
	voice   = 0x80
	silence = 127
)

// talking is the level of a voice that peaks at loudest -dBov: words of about 400 ms whose packets
// spread over 20 dB, with 200 ms between them.
func talking(loudest int) func(index int) byte {
	random := rand.New(rand.NewPCG(1, 2))
	return func(index int) byte {
		if index%30 >= 20 {
			return byte(min(silence, loudest+35))
		}
		return byte(voice | min(silence, loudest+random.IntN(20)))
	}
}

// spokeOnce is a person who says a sentence as the call starts and then only listens.
func spokeOnce(index int) byte {
	if index < 2*micRate {
		return voice | 25
	}
	return silence
}

// fan is a steady noise that Opus sends as voice, as loud as a faint tutor.
func fan(int) byte { return voice | 57 }

// watchedShare joins a viewer whose link carries the lowest layer of one camera and not of two, and
// returns the share of the time in which the node forwarded each publisher's camera.
func watchedShare(t *testing.T, tutorLevel, studentLevel func(index int) byte) (tutorShare, studentShare float64) {
	t.Helper()
	svc := startService(t, newAuthority(t, "chalk test CA"))
	svc.grantSources(t, scopeA, scopeB, scopeD)
	join := func(name string, scope protocol.Scope, level func(index int) byte) *participant {
		p := &participant{name: name, scope: scope, link: newLink(t)}
		p.peer = newPeerThrough(t, p.link, true, true, sdp.AudioLevelURI)
		p.conn = svc.createSession(t, "create-"+name, scope)
		if level != nil {
			p.publish(t, svc, publishing{cameras: 1, chunks: [2]int{1100, 1100}, frameBytes: [3]int{frameBytes(1500), frameBytes(300)}, level: level})
		}
		return p
	}
	student := join("student", scopeB, studentLevel)
	time.Sleep(3 * time.Second) // the student's sentence is over before the tutor says a word
	tutor := join("tutor", scopeA, tutorLevel)
	viewer := &participant{name: "viewer", scope: scopeD, link: newLink(t)}
	viewer.link.shape(750_000, 750_000/8/4, 20*time.Millisecond, 0, 0)
	viewer.peer = newMediaPeer(t, viewer.link, true)
	viewer.conn = svc.createSession(t, "create-viewer", scopeD)
	timeArrivals(viewer.peer) // it answers with feedback only for tracks someone reads
	viewer.pull(t, svc, []protocol.Track{remote(student, micName), remote(tutor, micName), remote(student, cameraName), remote(tutor, cameraName)})

	time.Sleep(10 * time.Second) // the estimate settles
	const samples = 100
	var on [2]int
	for range samples {
		time.Sleep(100 * time.Millisecond)
		var state protocol.InspectResponse
		svc.mustCall(t, "/v1/sessions/"+viewer.conn+"/inspect", protocol.InspectRequest{Scope: viewer.scope}, &state)
		for _, track := range state.Tracks {
			if track.Subscription == nil || track.TrackName != cameraName || track.Subscription.State != protocol.SubscriptionActive {
				continue
			}
			for index, publisher := range []*participant{tutor, student} {
				if track.SessionID == publisher.conn {
					on[index]++
				}
			}
		}
	}
	return float64(on[0]) / samples, float64(on[1]) / samples
}

// On a link with room for one camera the viewer sees the tutor who is talking, however faint the
// tutor's device sends the voice, and not the student who said one sentence before.
func TestAThinLinkShowsTheOneWhoTalks(t *testing.T) {
	for _, test := range []struct {
		name           string
		tutor, student func(index int) byte
	}{
		{"a normal voice", talking(20), spokeOnce},
		{"a faint voice", talking(54), spokeOnce},
		{"a normal voice next to a fan", talking(20), fan},
		{"a faint voice next to a fan", talking(54), fan},
	} {
		t.Run(test.name, func(t *testing.T) {
			tutor, student := watchedShare(t, test.tutor, test.student)
			t.Logf("%s: the viewer got the tutor's camera %.0f%% and the student's %.0f%% of the time", test.name, tutor*100, student*100)
			// A busy test machine can pause every camera for a while, but never picks the wrong one.
			if student > 0.1 || tutor < student+0.3 {
				t.Errorf("%s: the viewer got the camera of the tutor who talks %.0f%% of the time, and the silent student's %.0f%%", test.name, tutor*100, student*100)
			}
		})
	}
}
