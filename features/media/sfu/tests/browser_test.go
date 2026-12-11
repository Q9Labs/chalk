package tests

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/features/media/sfu/internal/config"
	"github.com/q9labs/chalk/features/media/sfu/internal/dataplane"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// TestBrowserCall runs a real browser against the node: one page publishes its fake camera and
// microphone as alice and receives them back as bob, so the node decrypts the browser's SRTP and
// the browser decrypts the node's. SFU_BROWSER names a Chromium or Firefox binary; the test
// skips without it, and SFU_SRTP_FAST_PATH=false runs it on Pion's SRTP session instead.
//
//	SFU_BROWSER=$(find ~/.cache/ms-playwright -name chrome -type f | head -1) go test -run TestBrowserCall ./tests
func TestBrowserCall(t *testing.T) {
	browser := os.Getenv("SFU_BROWSER")
	if browser == "" {
		t.Skip("SFU_BROWSER is not set")
	}
	fastPath := os.Getenv("SFU_SRTP_FAST_PATH") != "false"
	svc := startService(t, newAuthority(t, "chalk test CA"), func(cfg *config.Config) { cfg.SRTPFastPath = fastPath })
	svc.grantSources(t, scopeA)
	connA, connB := svc.createSession(t, op(), scopeA), svc.createSession(t, op(), scopeB)
	activated := dataplane.Activations()

	results := make(chan browserResult, 1)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(browserPage))
	})
	exchange := func(path string, handle func(request browserSignal) (browserSignal, protocol.ErrorBody)) {
		mux.HandleFunc("POST "+path, func(w http.ResponseWriter, r *http.Request) {
			var request browserSignal
			if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			response, problem := handle(request)
			if problem.Code != "" {
				http.Error(w, problem.Code+": "+problem.Message, http.StatusBadGateway)
				return
			}
			_ = json.NewEncoder(w).Encode(response)
		})
	}
	exchange("/publish", func(request browserSignal) (browserSignal, protocol.ErrorBody) {
		var pushed protocol.TracksResponse
		_, problem := svc.callProblem(t, "/v1/sessions/"+connA+"/tracks", protocol.TracksRequest{
			OperationID: op(), Scope: scopeA, SessionDescription: &protocol.SessionDescription{Type: "offer", SDP: request.SDP},
			Tracks: []protocol.Track{
				{Location: protocol.LocationLocal, Mid: request.AudioMid, TrackName: micName, Source: "microphone"},
				{Location: protocol.LocationLocal, Mid: request.VideoMid, TrackName: cameraName, Source: "camera"},
			},
		}, &pushed)
		if pushed.SessionDescription == nil {
			return browserSignal{}, problem
		}
		return browserSignal{SDP: pushed.SessionDescription.SDP}, problem
	})
	exchange("/pull", func(browserSignal) (browserSignal, protocol.ErrorBody) {
		var pulled protocol.TracksResponse
		_, problem := svc.callProblem(t, "/v1/sessions/"+connB+"/tracks", protocol.TracksRequest{OperationID: op(), Scope: scopeB, Tracks: []protocol.Track{
			{Location: protocol.LocationRemote, SessionID: connA, TrackName: micName},
			{Location: protocol.LocationRemote, SessionID: connA, TrackName: cameraName},
		}}, &pulled)
		if pulled.SessionDescription == nil {
			return browserSignal{}, problem
		}
		return browserSignal{SDP: pulled.SessionDescription.SDP}, problem
	})
	exchange("/answer", func(request browserSignal) (browserSignal, protocol.ErrorBody) {
		_, problem := svc.callProblem(t, "/v1/sessions/"+connB+"/renegotiate", protocol.RenegotiateRequest{OperationID: op(), Scope: scopeB,
			SessionDescription: protocol.SessionDescription{Type: "answer", SDP: request.SDP}}, nil)
		return browserSignal{}, problem
	})
	mux.HandleFunc("POST /result", func(w http.ResponseWriter, r *http.Request) {
		var result browserResult
		_ = json.NewDecoder(r.Body).Decode(&result)
		select {
		case results <- result:
		default:
		}
	})
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	command := browserCommand(ctx, t, browser, "http://"+listener.Addr().String()+"/")
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = command.Process.Kill(); _ = command.Wait() })

	var result browserResult
	select {
	case result = <-results:
	case <-ctx.Done():
		t.Fatalf("%s reported nothing in time", filepath.Base(browser))
	}
	t.Logf("%s received %+v", filepath.Base(browser), result)
	if result.Error != "" {
		t.Fatalf("the page failed: %s", result.Error)
	}
	if result.AudioPackets < 200 || result.VideoFrames < 60 {
		t.Fatalf("bob received %d audio packets and decoded %d video frames in the window", result.AudioPackets, result.VideoFrames)
	}
	if fastPath && dataplane.Activations() == activated {
		t.Fatal("the node's SRTP sender never took over from Pion")
	}
}

type browserSignal struct {
	SDP      string `json:"sdp"`
	AudioMid string `json:"audioMid,omitempty"`
	VideoMid string `json:"videoMid,omitempty"`
}

type browserResult struct {
	Error        string `json:"error"`
	AudioPackets int    `json:"audioPackets"`
	VideoPackets int    `json:"videoPackets"`
	VideoFrames  int    `json:"videoFrames"`
	Alice        string `json:"alice"`
	Bob          string `json:"bob"`
	AliceSent    int    `json:"aliceSent"`
}

// browserCommand starts Chromium or Firefox headless with a fake camera and microphone.
func browserCommand(ctx context.Context, t *testing.T, binary, url string) *exec.Cmd {
	profile := t.TempDir()
	if strings.Contains(filepath.Base(binary), "firefox") {
		prefs := `user_pref("media.navigator.streams.fake", true);
user_pref("media.navigator.permission.disabled", true);
user_pref("media.peerconnection.ice.loopback", true);
user_pref("media.peerconnection.ice.obfuscate_host_addresses", false);
`
		if err := os.WriteFile(filepath.Join(profile, "user.js"), []byte(prefs), 0o600); err != nil {
			t.Fatal(err)
		}
		return exec.CommandContext(ctx, binary, "--headless", "--no-remote", "--profile", profile, url)
	}
	return exec.CommandContext(ctx, binary, "--headless=new", "--no-sandbox", "--no-first-run", "--user-data-dir="+profile,
		"--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required",
		"--disable-features=WebRtcHideLocalIpsWithMdns", url)
}

// browserPage publishes as alice, pulls alice's tracks as bob, and reports what bob received
// over eight seconds.
const browserPage = `<!doctype html><script>
const post = (path, body) => fetch(path, {method: "POST", body: JSON.stringify(body)}).then(async (r) => {
  if (!r.ok) throw new Error(path + ": " + await r.text());
  return r.headers.get("content-length") === "0" ? {} : r.json().catch(() => ({}));
});
const gathered = (pc) => new Promise((done) => {
  if (pc.iceGatheringState === "complete") return done();
  pc.addEventListener("icegatheringstatechange", () => pc.iceGatheringState === "complete" && done());
});
async function run() {
  const stream = await navigator.mediaDevices.getUserMedia({audio: true, video: {width: 640, height: 360}});
  const alice = new RTCPeerConnection();
  const audio = alice.addTransceiver(stream.getAudioTracks()[0], {direction: "sendonly"});
  const video = alice.addTransceiver(stream.getVideoTracks()[0], {direction: "sendonly"});
  await alice.setLocalDescription(await alice.createOffer());
  await gathered(alice);
  const pushed = await post("/publish", {sdp: alice.localDescription.sdp, audioMid: audio.mid, videoMid: video.mid});
  await alice.setRemoteDescription({type: "answer", sdp: pushed.sdp});
  const bob = new RTCPeerConnection();
  const pulled = await post("/pull", {sdp: ""});
  await bob.setRemoteDescription({type: "offer", sdp: pulled.sdp});
  await bob.setLocalDescription(await bob.createAnswer());
  await gathered(bob);
  await post("/answer", {sdp: bob.localDescription.sdp});
  await new Promise((done) => setTimeout(done, 8000));
  const result = {audioPackets: 0, videoPackets: 0, videoFrames: 0, alice: alice.connectionState, bob: bob.connectionState, aliceSent: 0};
  (await alice.getStats()).forEach((r) => { if (r.type === "outbound-rtp") result.aliceSent += r.packetsSent || 0; });
  (await bob.getStats()).forEach((r) => {
    if (r.type !== "inbound-rtp") return;
    if (r.kind === "audio") result.audioPackets += r.packetsReceived || 0;
    if (r.kind === "video") { result.videoPackets += r.packetsReceived || 0; result.videoFrames += r.framesDecoded || 0; }
  });
  await post("/result", result);
}
run().catch((e) => post("/result", {error: String(e)}));
</script>`
