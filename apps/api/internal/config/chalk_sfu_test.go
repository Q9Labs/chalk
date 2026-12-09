package config

import (
	"slices"
	"testing"
)

// The stored CHALK_SFU_NODES value may still carry the retired standby: prefix when this build
// deploys, so it must parse to the same equal peers as the value without it.
func TestChalkSFUNodesReadLegacyRolePrefixAsEqualPeers(t *testing.T) {
	want := []ChalkSFUNode{
		{ID: "sfu-a", ControlURL: "https://10.0.0.1:7443"},
		{ID: "sfu-b", ControlURL: "https://10.0.0.2:7443"},
	}
	for _, raw := range []string{
		"sfu-a=https://10.0.0.1:7443,sfu-b=https://10.0.0.2:7443",
		"sfu-a=https://10.0.0.1:7443,standby:sfu-b=https://10.0.0.2:7443",
		"primary:sfu-a=https://10.0.0.1:7443, standby:sfu-b=https://10.0.0.2:7443",
	} {
		nodes, err := ParseChalkSFUNodes(raw)
		if err != nil {
			t.Fatalf("%q: %v", raw, err)
		}
		if !slices.Equal(nodes, want) {
			t.Fatalf("%q parsed to %+v, want %+v", raw, nodes, want)
		}
	}
	if _, err := ParseChalkSFUNodes("spare:sfu-b=https://10.0.0.2:7443"); err == nil {
		t.Fatal("an unknown prefix parsed")
	}
}
