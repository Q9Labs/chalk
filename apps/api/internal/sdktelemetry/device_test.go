package sdktelemetry

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"testing"
	"time"
)

func deviceBatch(device string, events ...string) string {
	return `{"version":2,"source_id":"` + testSource + `","batch_id":"` + testBatch + `","next_seq":10,"device":"` + device + `","events":[` + strings.Join(events, ",") + `]}`
}

// iPadOS Safari sends a Mac User-Agent, so client_os says macos. The device the SDK detected goes on every row of the
// batch, the legacy vocabulary's and the kernel records' alike.
func TestTheBatchDeviceGoesOnEveryRow(t *testing.T) {
	request, frame := Decode(strings.NewReader(deviceBatch("ipad", ledgerEvent(0, ""), kernelRecord(1, nil))))
	if frame != "" {
		t.Fatalf("frame reason = %q", frame)
	}
	logs := &bytes.Buffer{}
	stamp := request.Stamp([]any{"client_family", "safari", "client_os", "macos"}, []any{"participant_id", "a1000000-0000-4000-8000-000000000001"})
	if response := Log(context.Background(), slog.New(slog.NewJSONHandler(logs, nil)), request, time.Now(), stamp); response.Accepted != 2 {
		t.Fatalf("response = %+v, want both events accepted", response)
	}
	lines := bufio.NewScanner(logs)
	rows := 0
	for lines.Scan() {
		var row map[string]any
		if err := json.Unmarshal(lines.Bytes(), &row); err != nil {
			t.Fatal(err)
		}
		rows++
		if row["client_device"] != "ipad" {
			t.Errorf("row %v has client_device %v, want ipad", row["msg"], row["client_device"])
		}
	}
	if rows != 2 {
		t.Fatalf("logged %d rows, want 2", rows)
	}
	// A ledger batch's accepted rows reach the log store through its evidence payload, under the same stamp.
	payload, err := EvidencePayload(request, request.Events, time.Now(), stamp)
	if err != nil {
		t.Fatal(err)
	}
	var evidence []struct {
		Attributes map[string]any `json:"attributes"`
	}
	if err := json.Unmarshal(payload, &evidence); err != nil || len(evidence) != 2 {
		t.Fatalf("evidence = %s, %v", payload, err)
	}
	for _, row := range evidence {
		if row.Attributes["client_device"] != "ipad" {
			t.Errorf("evidence row %v has client_device %v, want ipad", row.Attributes["type"], row.Attributes["client_device"])
		}
	}
}

func TestTheBatchDeviceIsOneOfTheRegistryKinds(t *testing.T) {
	if _, frame := Decode(strings.NewReader(deviceBatch("toaster", ledgerEvent(0, "")))); frame != "device" {
		t.Fatalf("frame reason = %q, want device", frame)
	}
	request, frame := Decode(strings.NewReader(ledgerBatch(ledgerEvent(0, ""))))
	if frame != "" || request.Device != "" {
		t.Fatalf("a batch without a device: frame %q, device %q", frame, request.Device)
	}
}

// The API stamps the device from the frame, so a record cannot name one of its own.
func TestARecordCannotCarryTheDevice(t *testing.T) {
	request, frame := Decode(strings.NewReader(ledgerBatch(kernelRecord(0, map[string]any{"client_device": "ipad"}))))
	if frame != "" {
		t.Fatalf("frame reason = %q", frame)
	}
	if reason := request.Events[0].Rejection(); reason == "" {
		t.Fatal("a record that names client_device was accepted")
	}
}

// A refused device says why in closed labels only: the sorted browser message, the permission the browser
// reported afterwards, and whether the page was framed. Free text in error_message is refused.
func TestDeviceFailedCarriesItsRefusalContext(t *testing.T) {
	framed := true
	event := Event{Type: "device_failed", ErrorName: "NotAllowedError", DeviceKind: "microphone", ErrorMessage: "permission_denied_by_system", PermissionQueryState: "granted", InIframe: &framed}
	if reason := event.Check(); reason != "" {
		t.Fatalf("Check() = %q, want accepted", reason)
	}
	event.ErrorMessage = "Permission denied for Studio AirPods"
	if reason := event.Check(); reason == "" {
		t.Fatal("Check() accepted free text in error_message")
	}
	event.ErrorMessage, event.Type = "", "media_state"
	if reason := event.Check(); reason == "" {
		t.Fatal("Check() accepted in_iframe on an event that is not device_failed")
	}
}
