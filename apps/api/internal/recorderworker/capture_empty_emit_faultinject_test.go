//go:build faultinject

package recorderworker

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"os"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/capturesignaling"
	"github.com/q9labs/chalk/apps/api/internal/obs"
	"github.com/q9labs/chalk/apps/api/internal/recordercapture"
)

// TestRecordingEmptyCaptureEmitter runs the tagged RTP-drop fault through the production capture
// reader, then asks the production summary emitter to report the empty writer that results.
// CHALK_CAPTURE_FINISHED_OUT hands the row to the recording fault harness.
func TestRecordingEmptyCaptureEmitter(t *testing.T) {
	t.Setenv("CHALK_RECORDER_FAULT", "drop_rtp")
	packets := make([]*rtp.Packet, 0, 8)
	for sequence := uint16(1); sequence <= 8; sequence++ {
		packets = append(packets, &rtp.Packet{Header: rtp.Header{SequenceNumber: sequence, Timestamp: uint32(sequence) * 3000}, Payload: []byte{1}})
	}
	track := &captureTestTrack{
		capture: captureplane.PulledCaptureTrack{CaptureTrack: captureplane.CaptureTrack{TrackReference: "track", OwnerReference: "owner", Kind: captureplane.TrackKindVideo}, MID: "0"},
		codec:   "vp8",
		packets: packets,
		readErr: captureTimeoutError{},
	}
	events := make(chan captureRuntimeEvent, len(packets)+1)
	stop, err := startCaptureReader(context.Background(), &captureTestPeer{}, "0", track, time.Millisecond, 0, events, time.Time{})
	if err != nil {
		t.Fatalf("start capture reader: %v", err)
	}
	time.Sleep(25 * time.Millisecond)
	stop()
	for {
		select {
		case event := <-events:
			if event.packet != nil {
				t.Fatal("drop_rtp was active, but the production reader handed media to the capture")
			}
		default:
			goto dropped
		}
	}

dropped:
	var output bytes.Buffer
	obs.Configure(obs.Config{Logger: slog.New(slog.NewJSONHandler(&output, nil)), Module: "recorder_capture", Env: "test", SourceID: "src-test"})
	t.Cleanup(func() { obs.Configure(obs.Config{Module: "recorder_capture", Env: "test", SourceID: "src-test"}) })
	attempt := &PionCaptureAttempt{
		authority: recordercapture.AttemptAuthority{
			TenantID:    captureTestID(t, "11111111-1111-4111-8111-111111111111"),
			EpisodeID:   captureTestID(t, "33333333-3333-4333-8333-333333333333"),
			RecordingID: captureTestID(t, "44444444-4444-4444-8444-444444444444"),
			JobID:       captureTestID(t, "77777777-7777-4777-8777-777777777777"),
		},
		config: CaptureAttemptConfig{}.normalized(),
	}
	writer := newCaptureBundleWriter(attempt)
	logCaptureSummary(context.Background(), attempt, writer, capturesignaling.ErrMediaStopped, nil)

	var row map[string]any
	for _, line := range bytes.Split(bytes.TrimSpace(output.Bytes()), []byte("\n")) {
		if len(line) == 0 {
			continue
		}
		if err := json.Unmarshal(line, &row); err != nil {
			t.Fatalf("capture row is not json: %v", err)
		}
	}
	if row == nil || row["name"] != obs.EventRecordingCaptureFinished {
		t.Fatal("the production capture summary emitted no recording.capture_finished row")
	}
	if row["recording_capture_outcome"] != "stopped_without_media" || row["capture_packet_count"] != float64(0) {
		t.Fatalf("capture summary does not report the dropped media as empty: %#v", row)
	}
	if path := os.Getenv("CHALK_CAPTURE_FINISHED_OUT"); path != "" {
		encoded, err := json.Marshal(row)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, append(encoded, '\n'), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}
