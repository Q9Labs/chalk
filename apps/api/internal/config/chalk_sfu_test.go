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

// A node may name its region after its ID, and a value without regions still parses as before, so
// regions roll out one node at a time.
func TestChalkSFUNodesReadAnOptionalRegion(t *testing.T) {
	nodes, err := ParseChalkSFUNodes("sfu-a@sgp1=https://10.0.0.1:7443, standby:sfu-b@fra1=https://10.0.0.2:7443,sfu-c=https://10.0.0.3:7443")
	if err != nil {
		t.Fatal(err)
	}
	want := []ChalkSFUNode{
		{ID: "sfu-a", ControlURL: "https://10.0.0.1:7443", Region: "sgp1"},
		{ID: "sfu-b", ControlURL: "https://10.0.0.2:7443", Region: "fra1"},
		{ID: "sfu-c", ControlURL: "https://10.0.0.3:7443"},
	}
	if !slices.Equal(nodes, want) {
		t.Fatalf("parsed to %+v, want %+v", nodes, want)
	}
	for _, raw := range []string{
		"sfu-a@=https://10.0.0.1:7443",
		"sfu-a@FRA1=https://10.0.0.1:7443",
		"sfu-a@fra1@ams3=https://10.0.0.1:7443",
		"@fra1=https://10.0.0.1:7443",
		"sfu-a@1fra=https://10.0.0.1:7443",
	} {
		if _, err := ParseChalkSFUNodes(raw); err == nil {
			t.Fatalf("%q parsed", raw)
		}
	}
}

// A fleet whose standing nodes the window controller keeps lists no static node, and then must name its home region.
func TestChalkSFUStaticNodesAreOptionalOnlyWithAHomeRegion(t *testing.T) {
	for name, value := range map[string]string{
		ChalkSFUApplicationID: "pool", ChalkSFUServerName: "chalk-sfu", ChalkSFUCAFile: "ca.crt",
		ChalkSFUClientCertFile: "client.crt", ChalkSFUClientKeyFile: "client.key", ChalkSFUNodes: "",
	} {
		t.Setenv(name, value)
	}
	if err := loadChalkSFUDeployment(&ChalkSFUConfig{ApplicationID: "pool", ServerName: "chalk-sfu", CAFile: "ca.crt", ClientCertFile: "client.crt", ClientKeyFile: "client.key"}); err == nil {
		t.Fatal("accepted a fleet with no static node and no home region")
	}
	t.Setenv(ChalkSFUHomeRegion, "SGP1")
	if err := loadChalkSFUDeployment(&ChalkSFUConfig{ApplicationID: "pool", ServerName: "chalk-sfu", CAFile: "ca.crt", ClientCertFile: "client.crt", ClientKeyFile: "client.key"}); err == nil {
		t.Fatal("accepted a home region that is not a slug")
	}
	t.Setenv(ChalkSFUHomeRegion, "sgp1")
	config := ChalkSFUConfig{ApplicationID: "pool", ServerName: "chalk-sfu", CAFile: "ca.crt", ClientCertFile: "client.crt", ClientKeyFile: "client.key"}
	if err := loadChalkSFUDeployment(&config); err != nil || config.HomeRegion != "sgp1" || len(config.Nodes) != 0 {
		t.Fatalf("config=%+v err=%v", config, err)
	}
}
