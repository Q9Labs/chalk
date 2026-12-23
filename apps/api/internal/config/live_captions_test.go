package config

import "testing"

func TestLiveCaptionsSpacesTakesOnlyWholeSpaceIDs(t *testing.T) {
	const space = "22222222-2222-4222-8222-222222222222"
	for value, want := range map[string]int{"": 0, "  ": 0, space: 1, space + ", 33333333-3333-4333-8333-333333333333": 2} {
		t.Setenv(LiveCaptionsSpaces, value)
		if spaceIDs, err := loadLiveCaptionsSpaces(); err != nil || len(spaceIDs) != want {
			t.Errorf("%q gave %v, %v; want %d Spaces", value, spaceIDs, err, want)
		}
	}
	for _, value := range []string{"*", "all", "true", space + ",", "22222222"} {
		t.Setenv(LiveCaptionsSpaces, value)
		if spaceIDs, err := loadLiveCaptionsSpaces(); err == nil {
			t.Errorf("%q turned captions on for %v, want an error", value, spaceIDs)
		}
	}
}
