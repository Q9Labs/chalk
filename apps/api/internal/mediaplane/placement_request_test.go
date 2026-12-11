package mediaplane

import "testing"

func TestSizeTierParsesOnlyKnownTiers(t *testing.T) {
	for _, value := range SizeTierValues() {
		if _, ok := ParseSizeTier(value); !ok {
			t.Fatalf("ParseSizeTier(%q) refused a known tier", value)
		}
	}
	for _, value := range []string{"", "Small", "huge", "16+", "auto"} {
		if _, ok := ParseSizeTier(value); ok {
			t.Fatalf("ParseSizeTier(%q) accepted an unknown tier", value)
		}
	}
}

func TestExpectedParticipantsPrefersBookingThenSizeTier(t *testing.T) {
	small, medium, large := SizeTierSmall, SizeTierMedium, SizeTierLarge
	tests := []struct {
		name   string
		booked int
		tier   *SizeTier
		want   int
	}{
		{"booking wins over the tier", 9, &large, 9},
		{"small tier", 0, &small, 6},
		{"medium tier", 0, &medium, 15},
		{"large tier is a full Chalk SFU class", 0, &large, 16},
		{"no booking and no tier stays unbooked", 0, nil, 0},
	}
	for _, test := range tests {
		if got := ExpectedParticipants(test.booked, test.tier); got != test.want {
			t.Fatalf("%s: ExpectedParticipants = %d, want %d", test.name, got, test.want)
		}
		request := PlacementRequest{Expected: ExpectedParticipants(test.booked, test.tier)}
		if test.want == 0 && request.ExpectedSize() != DefaultExpectedParticipants {
			t.Fatalf("%s: an unbooked class is charged %d, want %d", test.name, request.ExpectedSize(), DefaultExpectedParticipants)
		}
	}
}
