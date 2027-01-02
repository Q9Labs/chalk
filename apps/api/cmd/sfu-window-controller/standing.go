package main

import (
	"context"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/adapters/chalksfu"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
)

// withStanding watches the static standing nodes, whose live /readyz headroom is the plan's first supply. Some
// standing room is required, static or kept by this controller: without it the plan would see none and keep a window
// node open for every class.
func withStanding(control chalksfu.WindowControl, sfu config.ChalkSFUConfig, policy *sfufleet.Policy) (chalksfu.WindowControl, error) {
	nodes, err := config.ParseChalkSFUNodes(os.Getenv(config.ChalkSFUNodes))
	if err == nil && len(nodes) == 0 && len(policy.StandingRegions) == 0 {
		err = fmt.Errorf("set %s to the static standing nodes, as the API lists them, or %s", config.ChalkSFUNodes, standingRegionsSetting)
	}
	if err == nil {
		err = standingInEachExtraRegion(policy.Regions, nodes, policy.StandingRegions)
	}
	if err == nil {
		control, err = control.WithStanding(sfu, nodes)
	}
	if err != nil {
		return control, fmt.Errorf("configure standing SFU nodes: %w", err)
	}
	policy.Standing = control
	return control, nil
}

// standingRegionsSetting names the regions the controller keeps a standing node in, each with the VPC its nodes join:
// "sgp1=<VPC UUID>,fra1=<VPC UUID>". Empty keeps none.
const standingRegionsSetting = "CHALK_SFU_STANDING_REGIONS"

func parseStandingRegions(raw string) (map[string]string, error) {
	regions := map[string]string{}
	for _, entry := range strings.Split(raw, ",") {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		region, vpc, found := strings.Cut(entry, "=")
		if _, seen := regions[region]; !found || seen || region == "" || vpc == "" {
			return nil, fmt.Errorf("%s must list region=<VPC UUID> entries, each region once", standingRegionsSetting)
		}
		regions[region] = vpc
	}
	return regions, nil
}

// requireSnapshotRegions refuses to start while the pinned snapshot is missing from a region a node may run in: a
// standing node there could never boot, and the release that pinned it should fail and roll back instead.
func requireSnapshotRegions(ctx context.Context, provider windowProvider) error {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	missing, err := provider.MissingSnapshotRegions(ctx)
	if err != nil {
		return fmt.Errorf("read the SFU window snapshot's regions: %w", err)
	}
	if len(missing) > 0 {
		return fmt.Errorf("the SFU window snapshot is not in %s; run infrastructure/sfu/window-image transfer", strings.Join(missing, ", "))
	}
	return nil
}
