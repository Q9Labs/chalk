package main

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/adapters/digitalocean"
	"github.com/q9labs/chalk/apps/api/internal/config"
)

const (
	homeVPC  = "123e4567-e89b-42d3-a456-426614174000"
	fra1VPC  = "123e4567-e89b-42d3-a456-426614174002"
	firewall = "123e4567-e89b-42d3-a456-426614174001"
)

func settings(extra string) func(string) string {
	values := map[string]string{"CHALK_SFU_WINDOW_REGION": "sgp1", "CHALK_SFU_WINDOW_VPC_UUID": homeVPC, extraRegionsKey: extra}
	return func(name string) string { return values[name] }
}

func sharedWindowConfig() digitalocean.SFUWindowConfig {
	return digitalocean.SFUWindowConfig{
		Token: "fixture-token", OwnerTag: "chalk-sfu-window-production", FirewallTag: "chalk-sfu-window-production-firewall",
		FirewallID: firewall, SnapshotID: 123456,
	}
}

// A controller.env from before regions runs the home region alone.
func TestTheControllerRunsTheHomeRegionAloneWithoutExtraRegions(t *testing.T) {
	regions, err := readWindowRegions(settings(""))
	if err != nil || !slices.Equal(regions, []windowRegion{{"sgp1", homeVPC}}) {
		t.Fatalf("regions %v, %v: want sgp1 alone", regions, err)
	}
	provider, names, err := newWindowProvider(sharedWindowConfig(), regions)
	if err != nil || !slices.Equal(names, []string{"sgp1"}) {
		t.Fatalf("names %v, %v: want sgp1", names, err)
	}
	if adapter, err := provider.in(""); err != nil || adapter != provider.regions["sgp1"] {
		t.Fatalf("a node with no region went to %v, %v: want the home adapter", adapter, err)
	}
}

func TestTheControllerOpensWindowsInEachExtraRegion(t *testing.T) {
	regions, err := readWindowRegions(settings(" fra1=" + fra1VPC + " "))
	if err != nil || !slices.Equal(regions, []windowRegion{{"sgp1", homeVPC}, {"fra1", fra1VPC}}) {
		t.Fatalf("regions %v, %v: want sgp1 then fra1", regions, err)
	}
	provider, names, err := newWindowProvider(sharedWindowConfig(), regions)
	if err != nil || !slices.Equal(names, []string{"sgp1", "fra1"}) {
		t.Fatalf("names %v, %v: want sgp1 and fra1", names, err)
	}
	if _, _, err := provider.Observe(context.Background(), "window-sfu-00000000-0000-0000-0000-000000000000", "lon1"); !errors.Is(err, errUnconfiguredRegion) {
		t.Fatalf("a node in an unconfigured region: %v, want errUnconfiguredRegion", err)
	}
}

func TestTheControllerRefusesAMalformedRegionList(t *testing.T) {
	for _, extra := range []string{"fra1", "fra1=", "=" + fra1VPC, "sgp1=" + fra1VPC, "fra1=" + fra1VPC + ",fra1=" + fra1VPC, "fra1=" + fra1VPC + ","} {
		if regions, err := readWindowRegions(settings(extra)); err == nil {
			t.Errorf("%q gave %v, want an error", extra, regions)
		}
	}
	for _, extra := range []string{"FRA1=" + fra1VPC, "fra1=not-a-uuid"} {
		regions, err := readWindowRegions(settings(extra))
		if err == nil {
			_, _, err = newWindowProvider(sharedWindowConfig(), regions)
		}
		if err == nil {
			t.Errorf("%q configured a provider, want an error", extra)
		}
	}
}

// A refused call names a region only where a node runs, so an extra window region needs a standing node there.
func TestEveryExtraWindowRegionNeedsAStandingNode(t *testing.T) {
	standing := []config.ChalkSFUNode{{ID: "sfu-a", Region: "sgp1"}, {ID: "sfu-b", Region: "fra1"}}
	if err := standingInEachExtraRegion([]string{"sgp1", "fra1"}, standing); err != nil {
		t.Fatal(err)
	}
	if err := standingInEachExtraRegion([]string{"sgp1"}, standing[1:]); err != nil {
		t.Fatalf("the home region needs no standing node: %v", err)
	}
	if err := standingInEachExtraRegion([]string{"sgp1", "fra1", "lon1"}, standing); err == nil {
		t.Fatal("accepted lon1 with no standing node there")
	}
}
