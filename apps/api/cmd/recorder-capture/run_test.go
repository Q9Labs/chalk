package main

import "testing"

func TestParseCaptureTapPathKeepsWebRTCUnlessAnAbsoluteSocketIsSet(t *testing.T) {
	for value, want := range map[string]string{"": "", "  ": "", "/run/chalk-tap/capture.sock": "/run/chalk-tap/capture.sock", " /run/chalk-tap/capture.sock ": "/run/chalk-tap/capture.sock"} {
		if got, err := parseCaptureTapPath(value); err != nil || got != want {
			t.Fatalf("parseCaptureTapPath(%q) = %q, %v; want %q", value, got, err, want)
		}
	}
	if _, err := parseCaptureTapPath("run/chalk-tap/capture.sock"); err == nil {
		t.Fatal("a relative tap path was accepted")
	}
}
