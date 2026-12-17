package main

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/q9labs/chalk/apps/api/internal/adapters/digitalocean"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
)

// extraRegionsKey lists the regions window nodes open in beyond the home region (CHALK_SFU_WINDOW_REGION and
// CHALK_SFU_WINDOW_VPC_UUID), each with its own VPC, as fra1=<vpc uuid>,lon1=<vpc uuid>. Unset, the controller runs
// the home region alone, exactly as before regions. Every region boots CHALK_SFU_WINDOW_SNAPSHOT_ID, so the snapshot
// must be transferred to each (scripts/releases/sfu_window.py pin does it).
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

// standingInEachExtraRegion requires a standing node in every extra window region. The API names a refused call's
// region from the nodes it places on, so a region with no standing node would never be named and never get a window
// node; the standing node is also what gives the region its reserve.
func standingInEachExtraRegion(regions []string, standing []config.ChalkSFUNode) error {
	for _, region := range regions[min(1, len(regions)):] {
		if !slices.ContainsFunc(standing, func(node config.ChalkSFUNode) bool { return node.Region == region }) {
			return fmt.Errorf("%s names %s, but %s lists no standing node there", extraRegionsKey, region, config.ChalkSFUNodes)
		}
	}
	return nil
}

// newWindowProvider configures one DigitalOcean adapter per region from the shared settings.
func newWindowProvider(shared digitalocean.SFUWindowConfig, regions []windowRegion) (windowProvider, []string, error) {
	provider := windowProvider{regions: make(map[string]*digitalocean.SFUWindow, len(regions)), home: regions[0].region}
	names := make([]string, 0, len(regions))
	for _, region := range regions {
		config := shared
		config.Region, config.VPCUUID = region.region, region.vpc
		adapter, err := digitalocean.NewSFUWindow(config)
		if err != nil {
			return windowProvider{}, nil, fmt.Errorf("configure SFU window provider for region %q: %w", region.region, err)
		}
		provider.regions[region.region] = adapter
		names = append(names, region.region)
	}
	return provider, names, nil
}

// windowProvider sends each node's requests to its region's adapter; a node that records no region is in the home
// region.
type windowProvider struct {
	regions map[string]*digitalocean.SFUWindow
	home    string
}

var errUnconfiguredRegion = errors.New("the SFU window node is in a region the controller is not configured for; keep the region in " + extraRegionsKey + " until its nodes are gone")

func (p windowProvider) in(region string) (*digitalocean.SFUWindow, error) {
	if region == "" {
		region = p.home
	}
	if adapter, ok := p.regions[region]; ok {
		return adapter, nil
	}
	return nil, errUnconfiguredRegion
}

func (p windowProvider) Observe(ctx context.Context, id, region string) (sfufleet.Droplet, bool, error) {
	adapter, err := p.in(region)
	if err != nil {
		return sfufleet.Droplet{}, false, err
	}
	droplet, found, err := adapter.Observe(ctx, id)
	return sfufleet.Droplet(droplet), found, err
}

func (p windowProvider) Inspect(ctx context.Context, id, region string, providerID int64) (sfufleet.Droplet, bool, error) {
	adapter, err := p.in(region)
	if err != nil {
		return sfufleet.Droplet{}, false, err
	}
	droplet, found, err := adapter.Inspect(ctx, id, providerID)
	return sfufleet.Droplet(droplet), found, err
}

func (p windowProvider) Create(ctx context.Context, id, region string) (int64, bool, error) {
	adapter, err := p.in(region)
	if err != nil {
		return 0, false, err
	}
	providerID, err := adapter.Create(ctx, id)
	return providerID, err == nil || errors.Is(err, digitalocean.ErrSFUWindowCreateUnknown) ||
		errors.Is(err, digitalocean.ErrSFUWindowExists), err
}

func (p windowProvider) Destroy(ctx context.Context, id, region string, providerID int64) error {
	adapter, err := p.in(region)
	if err != nil {
		return err
	}
	return adapter.Destroy(ctx, id, providerID)
}
