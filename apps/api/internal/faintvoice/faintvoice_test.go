package faintvoice

import (
	"encoding/json"
	"math"
	"os"
	"testing"
)

// TestTheRuleIsTheSDKs holds the numbers and the verdicts to the file the SDK's test reads.
func TestTheRuleIsTheSDKs(t *testing.T) {
	encoded, err := os.ReadFile("../../../../contract/schema/faint-voice-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var contract struct {
		Levels map[string]float64
		Voices []struct {
			Name    string
			Seconds []float64
			Faint   bool
			Raise   float64
		}
	}
	if err := json.Unmarshal(encoded, &contract); err != nil {
		t.Fatal(err)
	}
	ours := map[string]float64{
		"faint": Faint, "target": Target, "enough": Enough, "maxRaise": MaxRaise, "up": Up, "down": Down,
		"voicedPackets": VoicedPackets, "floor": Floor, "spread": Spread, "needed": Needed, "memory": Memory,
	}
	if len(contract.Levels) != len(ours) {
		t.Fatalf("contract has %d numbers, want %d", len(contract.Levels), len(ours))
	}
	for name, want := range contract.Levels {
		if ours[name] != want {
			t.Errorf("%s = %v, contract says %v", name, ours[name], want)
		}
	}
	for _, voice := range contract.Voices {
		t.Run(voice.Name, func(t *testing.T) {
			var policy Policy
			var raise, highest float64
			seconds := 40
			if len(voice.Seconds) < Needed {
				seconds = len(voice.Seconds)
			}
			for second := range seconds {
				raise = policy.Observe(Second{Packets: 50, Level: voice.Seconds[second%len(voice.Seconds)]})
				highest = max(highest, raise)
			}
			if policy.IsFaint() != voice.Faint || math.Abs(raise-voice.Raise) > 0.5 {
				t.Errorf("faint = %v, raise = %.1f, want %v, %.1f", policy.IsFaint(), raise, voice.Faint, voice.Raise)
			}
			if !voice.Faint && highest != 0 {
				t.Errorf("raised by %.1f dB, want never", highest)
			}
		})
	}
}
