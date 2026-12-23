package captionworker_test

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"log/slog"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/pion/opus"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
	"github.com/q9labs/chalk/features/media/sfu/protocol/taptest"

	"github.com/q9labs/chalk/apps/api/internal/captionworker"
	"github.com/q9labs/chalk/apps/api/internal/livecaptions"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// apiStub lists one call to caption and keeps what the worker reports.
type apiStub struct {
	calls   []livecaptions.Call
	updates chan livecaptions.Update
}

func (a apiStub) Work(context.Context) ([]livecaptions.Call, error) { return a.calls, nil }

func (a apiStub) Publish(_ context.Context, update livecaptions.Update) error {
	a.updates <- update
	return nil
}

func newID(t *testing.T) utilities.ID {
	t.Helper()
	id, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	return id
}

// speakIntoTap serves the SFU side of the capture tap: one microphone that says a steady tone at the given
// loudness for a while and then goes quiet. It returns a count of the packets the worker has accepted.
func speakIntoTap(t *testing.T, loudness float64, speaking time.Duration) (path string, delivered func() int) {
	t.Helper()
	path = filepath.Join(taptest.SocketDir(t, "captions"), "tap.sock")
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	encoder, err := opus.NewEncoder(opus.WithSampleRate(48_000), opus.WithChannels(1), opus.WithBitrate(32_000))
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	count := 0
	go func() {
		connection, err := listener.Accept()
		if err != nil {
			return
		}
		defer func() { _ = connection.Close() }()
		kind, payload, err := protocol.NewCaptureTapFrameReader(connection).Read()
		if err != nil || kind != protocol.CaptureTapFrameStart {
			t.Errorf("tap opened with frame %d, %v", kind, err)
			return
		}
		start, err := protocol.DecodeCaptureTapStart(payload)
		if err != nil || len(start.Tracks) != 1 {
			t.Errorf("tap asked for %+v, %v; want one microphone", start, err)
			return
		}
		begin, err := protocol.EncodeCaptureTapTrackBegin(protocol.CaptureTapTrackBegin{
			TapID: start.TapID, StreamID: 7, Owner: start.Tracks[0].Owner, Track: start.Tracks[0].Track, Codec: protocol.CaptureTapCodecOpus,
			Source: protocol.CaptureTapSourceMicrophone, Kind: protocol.CaptureTapKindAudio, PayloadType: 111, ClockRate: 48_000, SSRC: 1,
		})
		if err != nil || protocol.WriteCaptureTapFrame(connection, begin) != nil {
			t.Errorf("announce microphone: %v", err)
			return
		}
		tick := time.NewTicker(20 * time.Millisecond)
		defer tick.Stop()
		began := time.Now()
		for sequence := 0; ; sequence++ {
			<-tick.C
			amplitude := loudness * math.Sqrt2
			if time.Since(began) > speaking {
				amplitude = 0
			}
			samples := make([]float32, 960)
			for i := range samples {
				samples[i] = float32(amplitude * math.Sin(2*math.Pi*300*float64(sequence*960+i)/48_000))
			}
			packet := make([]byte, 1500)
			size, err := encoder.EncodeFloat32(samples, packet)
			if err != nil {
				t.Errorf("encode tone: %v", err)
				return
			}
			media := protocol.CaptureTapMedia{TapID: start.TapID, StreamID: 7, ExtendedSequence: uint64(sequence), Timestamp: uint32(sequence * 960), SSRC: 1, PayloadType: 111, Payload: packet[:size]}
			frame := make([]byte, 4+protocol.CaptureTapMediaPayloadSize(size))
			copy(frame[protocol.EncodeCaptureTapMediaHeader(frame, &media):], media.Payload)
			if protocol.WriteCaptureTapFrame(connection, frame) != nil {
				return
			}
			mu.Lock()
			count++
			mu.Unlock()
		}
	}()
	return path, func() int {
		mu.Lock()
		defer mu.Unlock()
		return count
	}
}

// sonioxStream is one stream the worker opened on the Soniox stub.
type sonioxStream struct {
	connection *websocket.Conn
	start      map[string]any
	key        string
}

func (s sonioxStream) reply(t *testing.T, response string) {
	t.Helper()
	if err := s.connection.Write(context.Background(), websocket.MessageText, []byte(response)); err != nil {
		t.Errorf("reply as Soniox: %v", err)
	}
}

// hear returns the loudness of the next chunk, or false when the worker ended the audio.
func (s sonioxStream) hear(t *testing.T) (loudness float64, open bool) {
	t.Helper()
	kind, body, err := s.connection.Read(t.Context())
	if err != nil {
		t.Errorf("read audio as Soniox: %v", err)
		return 0, false
	}
	if kind == websocket.MessageText {
		if len(body) != 0 {
			t.Errorf("the stream ended with %q, want an empty message", body)
		}
		return 0, false
	}
	var sum float64
	for i := 0; i+1 < len(body); i += 2 {
		value := float64(int16(binary.LittleEndian.Uint16(body[i:]))) / math.MaxInt16
		sum += value * value
	}
	return math.Sqrt(sum / float64(len(body)/2)), true
}

// serveSoniox answers streams the way Soniox documents its real-time websocket.
func serveSoniox(t *testing.T, serve func(sonioxStream)) captionworker.Soniox {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		connection, err := websocket.Accept(w, r, nil)
		if err != nil {
			t.Errorf("accept Soniox stream: %v", err)
			return
		}
		defer func() { _ = connection.CloseNow() }()
		_, body, err := connection.Read(r.Context())
		if err != nil {
			t.Errorf("read Soniox start: %v", err)
			return
		}
		stream := sonioxStream{connection: connection, key: r.Header.Get("Authorization")}
		if err := json.Unmarshal(body, &stream.start); err != nil {
			t.Errorf("decode Soniox start: %v", err)
			return
		}
		serve(stream)
	}))
	t.Cleanup(server.Close)
	return captionworker.Soniox{URL: "ws" + strings.TrimPrefix(server.URL, "http"), Key: "test-key"}
}

// startWorker captions one call with one speaker until the test ends.
func startWorker(t *testing.T, tapPath string, provider captionworker.Provider, languages ...livecaptions.Language) (speakerID utilities.ID, updates <-chan livecaptions.Update) {
	t.Helper()
	speakerID = newID(t)
	api := apiStub{updates: make(chan livecaptions.Update, 100), calls: []livecaptions.Call{{
		TenantID: newID(t), EpisodeID: newID(t), Languages: languages,
		Microphones: []livecaptions.Microphone{{ParticipantID: speakerID, Owner: "connection", Track: "microphone"}},
	}}}
	ctx, stop := context.WithCancel(context.Background())
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		captionworker.Worker{Control: api, Provider: provider, TapPath: tapPath, Logger: slog.New(slog.DiscardHandler)}.Run(ctx)
	}()
	t.Cleanup(func() {
		stop()
		<-stopped
	})
	return speakerID, api.updates
}
