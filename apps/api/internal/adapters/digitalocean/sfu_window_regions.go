package digitalocean

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"strconv"
)

// MissingSnapshotRegions lists the regions a node may run in where the pinned snapshot is not available, sorted. A
// Droplet cannot boot from a snapshot outside its region, so the controller refuses to start while any is missing
// (infrastructure/sfu/window-image transfer copies it).
func (a *SFUWindow) MissingSnapshotRegions(ctx context.Context) ([]string, error) {
	var response struct {
		Image struct {
			ID      int64    `json:"id"`
			Regions []string `json:"regions"`
		} `json:"image"`
	}
	if err := a.send(ctx, http.MethodGet, "/v2/images/"+strconv.FormatInt(a.snapshotID, 10), nil, nil, &response, http.StatusOK); err != nil {
		return nil, err
	}
	if response.Image.ID != a.snapshotID {
		return nil, fmt.Errorf("%w: snapshot ID mismatch", ErrSFUWindowProvider)
	}
	var missing []string
	for region := range a.vpcs {
		if !slices.Contains(response.Image.Regions, region) {
			missing = append(missing, region)
		}
	}
	slices.Sort(missing)
	return missing, nil
}
