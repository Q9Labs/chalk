package main

import (
	"fmt"
	"maps"
	"slices"
	"strings"

	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
)

// extraRegionsKey lists the regions window nodes open in beyond the home region (CHALK_SFU_WINDOW_REGION and
// CHALK_SFU_WINDOW_VPC_UUID), each with its own VPC, as fra1=<vpc uuid>,lon1=<vpc uuid>. Unset, the controller runs
// the home region alone, exactly as before regions. Every region boots CHALK_SFU_WINDOW_SNAPSHOT_ID, so Promote copies the
// snapshot to each, and requireSnapshotRegions refuses to start while one lacks it.
const extraRegionsKey = "CHALK_SFU_WINDOW_EXTRA_REGIONS"

// windowRegion is one region window nodes open in and the VPC they join there.
type windowRegion struct{ region, vpc string }

// readWindowRegions is the home region, then each extra region in the order the setting lists them. Shapes are
// checked by digitalocean.NewSFUWindow; this checks the list itself.
func readWindowRegions(getenv func(string) string) ([]windowRegion, error) {
	regions := []windowRegion{{getenv("CHALK_SFU_WINDOW_REGION"), getenv("CHALK_SFU_WINDOW_VPC_UUID")}}
	extra := strings.TrimSpace(getenv(extraRegionsKey))
	if extra == "" {
		return regions, nil
	}
	for entry := range strings.SplitSeq(extra, ",") {
		region, vpc, ok := strings.Cut(strings.TrimSpace(entry), "=")
		if !ok || region == "" || vpc == "" {
			return nil, fmt.Errorf("%s must list region=vpc-uuid pairs separated by commas", extraRegionsKey)
		}
		for _, existing := range regions {
			if existing.region == region {
				return nil, fmt.Errorf("%s names region %s twice or repeats CHALK_SFU_WINDOW_REGION", extraRegionsKey, region)
			}
		}
		regions = append(regions, windowRegion{region, vpc})
	}
	return regions, nil
}

// loadRegions reads the regions demand opens windows in and those the controller keeps a standing node in into the
// policy, and returns the home region and the VPC of every region a node may run in.
func loadRegions(getenv func(string) string, policy *sfufleet.Policy) (home windowRegion, vpcs map[string]string, err error) {
	standing, err := parseStandingRegions(getenv(standingRegionsSetting))
	if err != nil {
		return home, nil, err
	}
	regions, err := readWindowRegions(getenv)
	if err != nil {
		return home, nil, err
	}
	policy.StandingRegions, policy.Regions = slices.Sorted(maps.Keys(standing)), regionNames(regions)
	vpcs, err = regionVPCs(regions, standing)
	return regions[0], vpcs, err
}

// regionNames is each window region's slug, the home region first.
func regionNames(regions []windowRegion) []string {
	names := make([]string, len(regions))
	for i, region := range regions {
		names[i] = region.region
	}
	return names
}

// regionVPCs is the VPC of every region a node may run in: the window regions and the standing ones. A region in both
// settings must name one VPC, since its nodes share it.
func regionVPCs(regions []windowRegion, standing map[string]string) (map[string]string, error) {
	vpcs := maps.Clone(standing)
	if vpcs == nil {
		vpcs = map[string]string{}
	}
	for _, region := range regions {
		if vpc, kept := vpcs[region.region]; kept && vpc != region.vpc {
			return nil, fmt.Errorf("%s names another VPC for %s than its window nodes join", standingRegionsSetting, region.region)
		}
		vpcs[region.region] = region.vpc
	}
	return vpcs, nil
}

// standingInEachExtraRegion requires a standing node in every extra window region, static or kept by this controller.
// The API names a refused call's region from the nodes it places on, so a region with no standing node would never be
// named and never get a window node; the standing node is also what gives the region its reserve.
func standingInEachExtraRegion(regions []string, static []config.ChalkSFUNode, kept []string) error {
	for _, region := range regions[min(1, len(regions)):] {
		if !slices.Contains(kept, region) && !slices.ContainsFunc(static, func(node config.ChalkSFUNode) bool { return node.Region == region }) {
			return fmt.Errorf("%s names %s, but neither %s nor %s has a standing node there", extraRegionsKey, region, config.ChalkSFUNodes, standingRegionsSetting)
		}
	}
	return nil
}
