package digitalocean

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
)

func (a *SFUWindow) expectedTags() []string {
	tags := []string{a.ownerTag, a.firewallTag}
	slices.Sort(tags)
	return tags
}

// verifyOwned pins the droplet to the exact identity this adapter creates.
// Destroy skips the image so a snapshot roll cannot strand a running node.
func (a *SFUWindow) verifyOwned(droplet sfuWindowDropletJSON, name string, checkImage bool) error {
	return a.verifyShape(droplet, name, checkImage, true)
}

func (a *SFUWindow) verifyCreateResponse(droplet sfuWindowDropletJSON, name string) error {
	return a.verifyShape(droplet, name, false, false)
}

// verifyShape checks a droplet against the node this adapter creates. A droplet left in a standing region the controller
// no longer keeps (requireVPC, so not a create response) has no configured VPC to compare. Its owner and firewall
// tags, controller-made name and size still prove it is this environment's node, so the controller can drain and delete it.
func (a *SFUWindow) verifyShape(droplet sfuWindowDropletJSON, name string, checkImage, requireVPC bool) error {
	tags := slices.Clone(droplet.Tags)
	slices.Sort(tags)
	switch {
	case droplet.ID <= 0, droplet.Name != name, droplet.SizeSlug != SFUWindowSize, !a.vpcMatches(droplet, requireVPC),
		!slices.Equal(tags, a.expectedTags()), checkImage && droplet.Image.ID != a.snapshotID:
		return ErrSFUWindowDrift
	}
	return nil
}

// vpcMatches reports whether the droplet sits in its region's VPC. A create response may omit the VPC; a droplet in a
// region with no configured VPC (a removed standing region) only needs a VPC of its own, never one a configured region
// uses (VPCs are regional, so that would be drift), and only outside a create response.
func (a *SFUWindow) vpcMatches(droplet sfuWindowDropletJSON, requireVPC bool) bool {
	vpc, known := a.vpcs[droplet.Region.Slug]
	if !known {
		return requireVPC && validRegionSlug(droplet.Region.Slug) && canonicalUUID(droplet.VPCUUID) &&
			!slices.Contains(slices.Collect(maps.Values(a.vpcs)), droplet.VPCUUID)
	}
	return droplet.VPCUUID == vpc || (!requireVPC && droplet.VPCUUID == "")
}

func mapSFUWindowDroplet(droplet sfuWindowDropletJSON) (SFUWindowDroplet, error) {
	var address netip.Addr
	for _, network := range droplet.Networks.V4 {
		if network.Type != "public" {
			continue
		}
		parsed, err := netip.ParseAddr(network.IPAddress)
		if err != nil || !parsed.Is4() || !parsed.IsGlobalUnicast() || parsed.IsPrivate() || address.IsValid() {
			return SFUWindowDroplet{}, fmt.Errorf("%w: public IPv4 address", ErrSFUWindowDrift)
		}
		address = parsed
	}
	return SFUWindowDroplet{ID: droplet.ID, Address: address, Active: droplet.Status == "active" && address.IsValid()}, nil
}

// dropletsNamed returns every droplet whose name equals name ignoring case, so a
// case variant is surfaced to verifyOwned instead of being ignored.
func (a *SFUWindow) dropletsNamed(ctx context.Context, name string) ([]sfuWindowDropletJSON, error) {
	path := "/v2/droplets"
	query := url.Values{"per_page": {strconv.Itoa(dropletsPerPage)}, "name": {name}}
	var matches []sfuWindowDropletJSON
	for page := 0; page < sfuWindowMaxPages; page++ {
		var response struct {
			Droplets []sfuWindowDropletJSON `json:"droplets"`
			Links    struct {
				Pages struct {
					Next string `json:"next"`
				} `json:"pages"`
			} `json:"links"`
		}
		if err := a.send(ctx, http.MethodGet, path, query, nil, &response, http.StatusOK); err != nil {
			return nil, err
		}
		for _, droplet := range response.Droplets {
			if strings.EqualFold(droplet.Name, name) {
				matches = append(matches, droplet)
			}
		}
		if response.Links.Pages.Next == "" {
			return matches, nil
		}
		next, err := a.nextQuery(response.Links.Pages.Next, path)
		if err != nil {
			return nil, err
		}
		query = next
	}
	return nil, fmt.Errorf("%w: too many pages", ErrSFUWindowProvider)
}

// verifyFirewall requires FirewallID to be the one succeeded firewall that
// targets exactly FirewallTag, and no other firewall to target either window tag.

// Destroy deletes the droplet with providerID only after reading it back by ID
// and confirming it is the exact window node called name. A missing droplet is success.
func (a *SFUWindow) Destroy(ctx context.Context, name string, providerID int64) error {
	_, present, err := a.Inspect(ctx, name, providerID)
	if err != nil || !present {
		return err
	}
	path := "/v2/droplets/" + strconv.FormatInt(providerID, 10)
	err = a.send(ctx, http.MethodDelete, path, nil, nil, nil, http.StatusNoContent)
	if errors.Is(err, errNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	slog.InfoContext(ctx, "sfu window droplet deletion accepted",
		"event", "sfu_window.destroy_accepted",
		"node_name", name,
		"provider_id", strconv.FormatInt(providerID, 10),
	)
	return nil
}

// Inspect confirms that the immutable provider ID still owns the window name.
func (a *SFUWindow) Inspect(ctx context.Context, name string, providerID int64) (SFUWindowDroplet, bool, error) {
	if !validSFUWindowName(name) || providerID <= 0 {
		return SFUWindowDroplet{}, false, ErrSFUWindowInvalid
	}
	path := "/v2/droplets/" + strconv.FormatInt(providerID, 10)
	var response struct {
		Droplet sfuWindowDropletJSON `json:"droplet"`
	}
	err := a.send(ctx, http.MethodGet, path, nil, nil, &response, http.StatusOK)
	if errors.Is(err, errNotFound) {
		// A token from another account also returns 404. Prove visibility
		// of the pinned environment firewall before accepting absence.
		return SFUWindowDroplet{}, false, a.verifyFirewall(ctx)
	}
	if err != nil {
		return SFUWindowDroplet{}, false, err
	}
	if response.Droplet.ID != providerID {
		return SFUWindowDroplet{}, false, fmt.Errorf("%w: provider ID mismatch", ErrSFUWindowDrift)
	}
	if err := a.verifyOwned(response.Droplet, name, false); err != nil {
		return SFUWindowDroplet{}, false, err
	}
	node, err := mapSFUWindowDroplet(response.Droplet)
	node.Outdated = response.Droplet.Image.ID != a.snapshotID
	return node, err == nil, err
}
