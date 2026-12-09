package config

import (
	"strings"
	"testing"
)

func testLookup(overrides map[string]string) Lookup {
	values := map[string]string{
		"SFU_TLS_CERT_FILE":   "cert.pem",
		"SFU_TLS_KEY_FILE":    "key.pem",
		"SFU_CLIENT_CA_FILE":  "ca.pem",
		"SFU_CLIENT_IDENTITY": "spiffe://chalkmeet.com/sfu/test",
	}
	for key, value := range overrides {
		values[key] = value
	}
	return func(key string) (string, bool) {
		value, ok := values[key]
		return value, ok
	}
}

func TestLoadRequiresRequestRoomForLargestOffer(t *testing.T) {
	_, err := Load(testLookup(map[string]string{"SFU_MAX_REQUEST_BYTES": "32768"}))
	if err == nil || !strings.Contains(err.Error(), "SFU_MAX_REQUEST_BYTES") {
		t.Fatalf("Load with a small request limit error = %v, want SFU_MAX_REQUEST_BYTES", err)
	}
}

func TestLoadAcceptsDefaultRequestLimit(t *testing.T) {
	cfg, err := Load(testLookup(nil))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.MaxRequestBytes != 384<<10 {
		t.Fatalf("MaxRequestBytes = %d, want %d", cfg.MaxRequestBytes, 384<<10)
	}
}

// The node reserves one camera per Participant, but keeps the subscription room a 2-camera
// reservation gave: a 16-Participant call needs 32 tracks per session, and a republished camera
// can briefly hold a second subscription per other Participant.
func TestLoadReservesOneCameraWithRepublishRoom(t *testing.T) {
	cfg, err := Load(testLookup(nil))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.CamerasPerParticipant != 1 || cfg.MaxSubscriptionsPerSession != 47 || cfg.MaxCaptureSubscriptions != 64 {
		t.Fatalf("cameras %d, subscriptions %d, capture subscriptions %d; want 1, 47, 64", cfg.CamerasPerParticipant, cfg.MaxSubscriptionsPerSession, cfg.MaxCaptureSubscriptions)
	}
	if _, err := Load(testLookup(map[string]string{"SFU_MAX_SUBSCRIPTIONS_PER_SESSION": "32"})); err != nil {
		t.Fatalf("Load with exactly a full call's 32 subscriptions: %v", err)
	}
	if _, err := Load(testLookup(map[string]string{"SFU_MAX_SUBSCRIPTIONS_PER_SESSION": "31"})); err == nil {
		t.Fatal("Load accepted 31 subscriptions, one short of a full 16-Participant call")
	}
}
