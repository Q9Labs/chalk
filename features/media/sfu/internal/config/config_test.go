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
