package main

import (
	"path/filepath"
	"testing"
)

func TestParseCaptureTapPathKeepsWebRTCUnlessAnAbsoluteSocketIsSet(t *testing.T) {
	socket := filepath.Join(t.TempDir(), "capture.sock")
	for value, want := range map[string]string{"": "", "  ": "", socket: socket, " " + socket + " ": socket} {
		if got, err := parseCaptureTapPath(value); err != nil || got != want {
			t.Fatalf("parseCaptureTapPath(%q) = %q, %v; want %q", value, got, err, want)
		}
	}
	if _, err := parseCaptureTapPath(filepath.Join("run", "chalk-tap", "capture.sock")); err == nil {
		t.Fatal("a relative tap path was accepted")
	}
}
