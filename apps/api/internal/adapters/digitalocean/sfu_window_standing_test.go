package digitalocean

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"testing"
)

const testStandingVPC = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff"

func standingAdapter(fake *fakeDigitalOcean) *SFUWindow {
	return fake.adapter(func(config *SFUWindowConfig) { config.StandingVPCs = map[string]string{"sgp1": testStandingVPC} })
}

// A standing node launches in its own region and VPC, and a Droplet there is owned like one in the controller's region.
func TestCreateInLaunchesAStandingNodeInItsRegionAndVPC(t *testing.T) {
	inSGP := func(d map[string]any) {
		d["region"] = map[string]any{"slug": "sgp1"}
		d["vpc_uuid"] = testStandingVPC
	}
	fake := newFakeDigitalOcean(t, nil)
	fake.handler = func(w http.ResponseWriter, r *http.Request, _ string) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v2/firewalls":
			writeJSON(w, http.StatusOK, map[string]any{"firewalls": []map[string]any{goodFirewall()}})
		case r.Method == http.MethodGet && r.URL.Path == "/v2/droplets":
			writeJSON(w, http.StatusOK, map[string]any{"droplets": []any{}})
		case r.Method == http.MethodPost && r.URL.Path == "/v2/droplets":
			writeJSON(w, http.StatusAccepted, map[string]any{"droplet": windowDroplet(inSGP, func(d map[string]any) { d["status"] = "new" })})
		case r.Method == http.MethodGet && r.URL.Path == "/v2/droplets/4242":
			writeJSON(w, http.StatusOK, map[string]any{"droplet": windowDroplet(inSGP)})
		default:
			http.Error(w, "unexpected", http.StatusTeapot)
		}
	}
	adapter := standingAdapter(fake)
	id, err := adapter.CreateIn(context.Background(), testWindowName, "sgp1")
	if err != nil || id != 4242 {
		t.Fatalf("CreateIn: id=%d err=%v", id, err)
	}
	var body map[string]any
	if err := json.Unmarshal([]byte(fake.requests[len(fake.requests)-1].Body), &body); err != nil {
		t.Fatal(err)
	}
	if body["region"] != "sgp1" || body["vpc_uuid"] != testStandingVPC {
		t.Fatalf("create body region=%v vpc=%v, want sgp1 in its VPC", body["region"], body["vpc_uuid"])
	}
	if droplet, found, err := adapter.Inspect(context.Background(), testWindowName, 4242); err != nil || !found || !droplet.Active {
		t.Fatalf("Inspect of a standing node: %+v %v %v", droplet, found, err)
	}
}

func TestCreateInRefusesARegionWithoutAVPC(t *testing.T) {
	fake := newFakeDigitalOcean(t, routes(nil, []map[string]any{goodFirewall()}))
	if _, err := standingAdapter(fake).CreateIn(context.Background(), testWindowName, "blr1"); !errors.Is(err, ErrSFUWindowInvalid) || len(fake.requests) != 0 {
		t.Fatalf("err=%v requests=%d, want a refusal before any request", err, len(fake.requests))
	}
}

// A Droplet in the wrong VPC for its region, or in an unconfigured region with no VPC at all, is not owned.
func TestStandingRegionDropletInTheWrongVPCIsDrift(t *testing.T) {
	for name, mutate := range map[string]func(map[string]any){
		"wrong VPC": func(d map[string]any) { d["region"] = map[string]any{"slug": "sgp1"} },
		"unknown region in a configured region's VPC": func(d map[string]any) {
			d["region"] = map[string]any{"slug": "blr1"}
			d["vpc_uuid"] = testStandingVPC
		},
		"unknown region without a VPC": func(d map[string]any) {
			d["region"] = map[string]any{"slug": "blr1"}
			d["vpc_uuid"] = ""
		},
	} {
		t.Run(name, func(t *testing.T) {
			fake := newFakeDigitalOcean(t, routes([]map[string]any{windowDroplet(mutate)}, []map[string]any{goodFirewall()}))
			if _, _, err := standingAdapter(fake).Inspect(context.Background(), testWindowName, 4242); !errors.Is(err, ErrSFUWindowDrift) {
				t.Fatalf("err=%v, want drift", err)
			}
		})
	}
}

func TestStandingVPCsMustBeValid(t *testing.T) {
	fake := newFakeDigitalOcean(t, nil)
	for _, vpcs := range []map[string]string{{"SGP1": testStandingVPC}, {"sgp1": "not-a-uuid"}, {testWindowRegion: testStandingVPC}} {
		config := SFUWindowConfig{
			Token: testWindowToken, BaseURL: fake.server.URL, OwnerTag: testWindowOwnerTag, FirewallTag: testWindowFirewallTag,
			FirewallID: testWindowFirewallID, SnapshotID: testWindowSnapshot, Region: testWindowRegion, VPCUUID: testWindowVPC, StandingVPCs: vpcs,
		}
		if _, err := NewSFUWindow(config); !errors.Is(err, ErrSFUWindowInvalid) {
			t.Errorf("accepted standing VPCs %v", vpcs)
		}
	}
}

func TestMissingSnapshotRegionsNamesRegionsWithoutTheSnapshot(t *testing.T) {
	fake := newFakeDigitalOcean(t, nil)
	fake.handler = func(w http.ResponseWriter, r *http.Request, _ string) {
		if r.Method == http.MethodGet && r.URL.Path == "/v2/images/987654321" {
			writeJSON(w, http.StatusOK, map[string]any{"image": map[string]any{"id": testWindowSnapshot, "regions": []string{testWindowRegion}}})
			return
		}
		http.Error(w, "unexpected", http.StatusTeapot)
	}
	missing, err := standingAdapter(fake).MissingSnapshotRegions(context.Background())
	if err != nil || !slices.Equal(missing, []string{"sgp1"}) {
		t.Fatalf("missing=%v err=%v, want sgp1", missing, err)
	}
}

// A standing node left in a region the operator removed from CHALK_SFU_STANDING_REGIONS has no configured VPC any more.
// The controller must still inspect and delete it, or its drain never finishes and every pass errors.
func TestRemovedStandingRegionDropletStaysInspectableAndDeletable(t *testing.T) {
	inAMS := func(d map[string]any) {
		d["region"] = map[string]any{"slug": "ams3"}
		d["vpc_uuid"] = "cccccccc-dddd-4eee-8fff-000000000000"
	}
	fake := newFakeDigitalOcean(t, routes([]map[string]any{windowDroplet(inAMS)}, []map[string]any{goodFirewall()}))
	adapter := standingAdapter(fake)
	if droplet, found, err := adapter.Inspect(context.Background(), testWindowName, 4242); err != nil || !found || !droplet.Active {
		t.Fatalf("Inspect in a removed region: %+v %v %v", droplet, found, err)
	}
	if err := adapter.Destroy(context.Background(), testWindowName, 4242); err != nil {
		t.Fatalf("Destroy in a removed region: %v", err)
	}
	if last := fake.requests[len(fake.requests)-1]; last.Method != http.MethodDelete {
		t.Fatalf("last request %s %s, want the delete", last.Method, last.Path)
	}
	if _, err := adapter.CreateIn(context.Background(), testWindowName, "ams3"); !errors.Is(err, ErrSFUWindowInvalid) {
		t.Fatalf("CreateIn in a removed region: %v, want a refusal", err)
	}
}
