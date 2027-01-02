package main

import (
	"maps"
	"testing"
)

func TestStandingRegionsSettingNamesEachRegionOnceWithItsVPC(t *testing.T) {
	regions, err := parseStandingRegions(" sgp1=aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee, fra1=bbbbbbbb-cccc-4ddd-8eee-ffffffffffff ,")
	want := map[string]string{"sgp1": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", "fra1": "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff"}
	if err != nil || !maps.Equal(regions, want) {
		t.Fatalf("regions=%v err=%v", regions, err)
	}
	if regions, err := parseStandingRegions(""); err != nil || len(regions) != 0 {
		t.Fatalf("empty setting: %v %v", regions, err)
	}
	for _, raw := range []string{"sgp1", "sgp1=", "=vpc", "sgp1=a,sgp1=b"} {
		if _, err := parseStandingRegions(raw); err == nil {
			t.Errorf("accepted %q", raw)
		}
	}
}
