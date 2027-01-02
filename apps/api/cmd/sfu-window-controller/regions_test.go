package main

import (
	"maps"
	"slices"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/config"
)

const (
	homeVPC = "123e4567-e89b-42d3-a456-426614174000"
	fra1VPC = "123e4567-e89b-42d3-a456-426614174002"
	lon1VPC = "123e4567-e89b-42d3-a456-426614174003"
)

func settings(extra string) func(string) string {
	values := map[string]string{"CHALK_SFU_WINDOW_REGION": "sgp1", "CHALK_SFU_WINDOW_VPC_UUID": homeVPC, extraRegionsKey: extra}
	return func(name string) string { return values[name] }
}

// A controller.env from before regions runs the home region alone.
func TestTheControllerRunsTheHomeRegionAloneWithoutExtraRegions(t *testing.T) {
	regions, err := readWindowRegions(settings(""))
	if err != nil || !slices.Equal(regions, []windowRegion{{"sgp1", homeVPC}}) {
		t.Fatalf("regions %v, %v: want sgp1 alone", regions, err)
	}
	if vpcs, err := regionVPCs(regions, nil); err != nil || !maps.Equal(vpcs, map[string]string{"sgp1": homeVPC}) {
		t.Fatalf("VPCs %v, %v: want sgp1 alone", vpcs, err)
	}
}

func TestTheControllerOpensWindowsInEachExtraRegion(t *testing.T) {
	regions, err := readWindowRegions(settings(" fra1=" + fra1VPC + " "))
	if err != nil || !slices.Equal(regions, []windowRegion{{"sgp1", homeVPC}, {"fra1", fra1VPC}}) {
		t.Fatalf("regions %v, %v: want sgp1 then fra1", regions, err)
	}
	if names := regionNames(regions); !slices.Equal(names, []string{"sgp1", "fra1"}) {
		t.Fatalf("names %v: want sgp1 and fra1", names)
	}
	// A node runs in an extra window region or a standing one, and a region in both settings names one VPC.
	vpcs, err := regionVPCs(regions, map[string]string{"fra1": fra1VPC, "lon1": lon1VPC})
	if err != nil || !maps.Equal(vpcs, map[string]string{"sgp1": homeVPC, "fra1": fra1VPC, "lon1": lon1VPC}) {
		t.Fatalf("VPCs %v, %v: want sgp1, fra1 and lon1", vpcs, err)
	}
	if vpcs, err := regionVPCs(regions, map[string]string{"fra1": lon1VPC}); err == nil {
		t.Fatalf("two VPCs for fra1 gave %v, want an error", vpcs)
	}
}

func TestTheControllerRefusesAMalformedRegionList(t *testing.T) {
	for _, extra := range []string{"fra1", "fra1=", "=" + fra1VPC, "sgp1=" + fra1VPC, "fra1=" + fra1VPC + ",fra1=" + fra1VPC, "fra1=" + fra1VPC + ","} {
		if regions, err := readWindowRegions(settings(extra)); err == nil {
			t.Errorf("%q gave %v, want an error", extra, regions)
		}
	}
}

// A refused call names a region only where a node runs, so an extra window region needs a standing node there.
func TestEveryExtraWindowRegionNeedsAStandingNode(t *testing.T) {
	standing := []config.ChalkSFUNode{{ID: "sfu-a", Region: "sgp1"}, {ID: "sfu-b", Region: "fra1"}}
	if err := standingInEachExtraRegion([]string{"sgp1", "fra1"}, standing, nil); err != nil {
		t.Fatal(err)
	}
	if err := standingInEachExtraRegion([]string{"sgp1"}, standing[1:], nil); err != nil {
		t.Fatalf("the home region needs no standing node: %v", err)
	}
	if err := standingInEachExtraRegion([]string{"sgp1", "fra1", "lon1"}, standing, nil); err == nil {
		t.Fatal("accepted lon1 with no standing node there")
	}
	// A standing node the controller keeps counts like a static one, so a fleet may list none in CHALK_SFU_NODES.
	if err := standingInEachExtraRegion([]string{"sgp1", "fra1"}, nil, []string{"fra1", "sgp1"}); err != nil {
		t.Fatal(err)
	}
}
