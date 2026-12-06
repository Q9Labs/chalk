package media

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"strconv"
	"testing"

	"github.com/pion/webrtc/v4"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// TestRecordingEmptySFUEmitter drives the production publication, ingress and capture-transport
// emitters for the empty-capture fault world. The RTP-drop fault is in the recorder; the SFU's
// account is that a participant sent media while the capture session forwarded none.
func TestRecordingEmptySFUEmitter(t *testing.T) {
	var output bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&output, nil))
	node := &Node{log: logger, incarnation: "sfu-test"}
	scope := func(participant string) protocol.Scope {
		return protocol.Scope{TenantID: "11111111-1111-4111-8111-111111111111", EpisodeID: "33333333-3333-4333-8333-333333333333", ParticipantID: participant, Generation: 1}
	}
	participant := &Session{id: "mc-p1", scope: scope("p1"), kind: ParticipantSession, node: node, published: map[string]*publication{}, subscribed: map[string]*subscription{}}
	captureDone := make(chan struct{})
	capture := &Session{id: "mc-cap1", scope: scope("cap1"), kind: CaptureSession, node: node, published: map[string]*publication{}, subscribed: map[string]*subscription{}, transport: newTransport(nil, 1024, captureDone)}

	participant.tracePublicationStarted("camera", webrtc.RTPCodecTypeVideo)
	layer := &ingressLayer{}
	layer.meter.packets.Store(1200)
	layer.meter.bytes.Store(1200000)
	publication := &publication{source: "camera", kind: webrtc.RTPCodecTypeVideo}
	publication.layers[0].Store(layer)
	participant.traceIngress("0", publication, monotonic(), false)
	capture.traceDownlink(nil, monotonic(), true)

	base, err := strconv.ParseInt(os.Getenv("CHALK_SFU_ROW_BASE_MS"), 10, 64)
	if err != nil || base == 0 {
		base = 1
	}
	var rows bytes.Buffer
	index := 0
	for _, line := range bytes.Split(bytes.TrimSpace(output.Bytes()), []byte("\n")) {
		if len(line) == 0 {
			continue
		}
		var row map[string]any
		if err := json.Unmarshal(line, &row); err != nil {
			t.Fatalf("sfu row is not json: %v", err)
		}
		event, _ := row["event"].(string)
		delete(row, "time")
		delete(row, "level")
		delete(row, "msg")
		row["event_id"] = fmt.Sprintf("%s|%d", event, index)
		row["est_server_ms"] = base + int64(index)*1000
		encoded, err := json.Marshal(row)
		if err != nil {
			t.Fatal(err)
		}
		rows.Write(encoded)
		rows.WriteByte('\n')
		index++
	}
	if index != 3 {
		t.Fatalf("production sfu emitters wrote %d rows, want publication, ingress and transport", index)
	}
	if path := os.Getenv("CHALK_SFU_ROWS_OUT"); path != "" {
		if err := os.WriteFile(path, rows.Bytes(), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}
