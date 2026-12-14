package digitalocean

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func windowTelemetry() SFUWindowTelemetry {
	return SFUWindowTelemetry{Endpoint: "https://api.axiom.co", MetricsHeaders: "Authorization=Bearer%20m,X-Axiom-Dataset=metrics", LogsHeaders: "Authorization=Bearer%20l,X-Axiom-Dataset=logs"}
}

func TestCreateSendsTelemetryAsUserDataWhenConfigured(t *testing.T) {
	fake := newFakeDigitalOcean(t, routes(nil, []map[string]any{goodFirewall()}))
	telemetry := windowTelemetry()
	if _, err := fake.adapter(func(c *SFUWindowConfig) { c.Telemetry = telemetry }).Create(context.Background(), testWindowName); err != nil {
		t.Fatalf("Create: %v", err)
	}
	var body struct {
		UserData string `json:"user_data"`
	}
	if err := json.Unmarshal([]byte(fake.requests[2].Body), &body); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(body.UserData, "#cloud-config\nwrite_files:\n") || !strings.HasSuffix(body.UserData, "runcmd:\n  - [/bin/bash, /run/chalk-window-telemetry/install]\n") {
		t.Fatalf("user data = %q", body.UserData)
	}
	for _, want := range []string{"/endpoint", "/metrics-headers", "/log-headers", "/install"} {
		if !strings.Contains(body.UserData, "path: /run/chalk-window-telemetry"+want) {
			t.Fatalf("user data lacks %s", want)
		}
	}
	for _, secret := range []string{telemetry.MetricsHeaders, telemetry.LogsHeaders} {
		if !strings.Contains(body.UserData, base64.StdEncoding.EncodeToString([]byte(secret))) {
			t.Fatalf("user data lacks an encoded header")
		}
	}
	if body.UserData != sfuWindowUserData(telemetry, nil) {
		t.Fatal("user data is not deterministic")
	}
}

func TestTelemetryWithoutHeadersOrEndpointIsRefused(t *testing.T) {
	for name, telemetry := range map[string]SFUWindowTelemetry{
		"headers without endpoint": {MetricsHeaders: "a=b"},
		"endpoint without headers": {Endpoint: "https://api.axiom.co"},
		"plain http":               {Endpoint: "http://api.axiom.co", LogsHeaders: "a=b"},
		"shell metacharacter":      {Endpoint: "https://api.axiom.co/|x", LogsHeaders: "a=b"},
		"endpoint with a path":     {Endpoint: "https://api.axiom.co/v1/logs", LogsHeaders: "a=b"},
		"endpoint with a query":    {Endpoint: "https://api.axiom.co/?a=b", LogsHeaders: "a=b"},
		"multiline headers":        {Endpoint: "https://api.axiom.co", LogsHeaders: "a=b\nc=d"},
	} {
		fake := newFakeDigitalOcean(t, routes(nil, nil))
		config := SFUWindowConfig{
			Token: testWindowToken, BaseURL: fake.server.URL, OwnerTag: testWindowOwnerTag, FirewallTag: testWindowFirewallTag, FirewallID: testWindowFirewallID,
			SnapshotID: testWindowSnapshot, Region: testWindowRegion, VPCUUID: testWindowVPC, Telemetry: telemetry,
		}
		if _, err := NewSFUWindow(config); !errors.Is(err, ErrSFUWindowInvalid) {
			t.Errorf("%s: err = %v, want ErrSFUWindowInvalid", name, err)
		}
	}
}

// Podman refuses a file on stdin for "secret create -" and cannot start in a directory the node user may not enter. Both failed on a
// real window node (27 Nov), so the script keeps the pipe and the cd that deploy gives it. The stubbed podman in
// sfu_window_telemetry_script_test.go refuses both too.
func TestTelemetryScriptFeedsPodmanThroughAPipeFromTheNodeHome(t *testing.T) {
	for _, want := range []string{"cd \"$root/home/chalk-sfu\"\n", "cat \"$dir/$file-headers\" | as_sfu podman secret create \"$secret\" -"} {
		if !strings.Contains(sfuWindowTelemetryScript, want) {
			t.Errorf("script lacks %q", want)
		}
	}
	if strings.Contains(sfuWindowTelemetryScript, "\"$secret\" - <") {
		t.Error("script redirects a file into podman secret create")
	}
}

func TestCreateSendsTheNodesCaptureIdentityBesideTelemetry(t *testing.T) {
	fake := newFakeDigitalOcean(t, routes(nil, []map[string]any{goodFirewall()}))
	var issuedFor []string
	issue := func(node string) ([]byte, []byte, error) {
		issuedFor = append(issuedFor, node)
		return []byte("certificate of " + node), []byte("key of " + node), nil
	}
	if _, err := fake.adapter(func(c *SFUWindowConfig) { c.Telemetry = windowTelemetry(); c.CaptureIdentity = issue }).Create(context.Background(), testWindowName); err != nil {
		t.Fatalf("Create: %v", err)
	}
	if len(issuedFor) != 1 || issuedFor[0] != testWindowName {
		t.Fatalf("issued for %v, want the new node only", issuedFor)
	}
	var body struct {
		UserData string `json:"user_data"`
	}
	if err := json.Unmarshal([]byte(fake.requests[2].Body), &body); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"  - path: /run/chalk-window-capture/worker.crt\n    permissions: '0600'\n    encoding: b64\n    content: " + base64.StdEncoding.EncodeToString([]byte("certificate of "+testWindowName)) + "\n",
		"  - path: /run/chalk-window-capture/worker.key\n    permissions: '0600'\n    encoding: b64\n    content: " + base64.StdEncoding.EncodeToString([]byte("key of "+testWindowName)) + "\n",
		"path: /run/chalk-window-telemetry/install",
	} {
		if !strings.Contains(body.UserData, want) {
			t.Fatalf("user data lacks %q:\n%s", want, body.UserData)
		}
	}
	if strings.Contains(body.UserData, "key of "+testWindowName) {
		t.Fatal("the worker key is in the user data unencoded")
	}

	// Without telemetry the identity still travels, and nothing runs.
	alone := sfuWindowUserData(SFUWindowTelemetry{}, []sfuWindowFile{{"/run/chalk-window-capture/worker.crt", "0600", "c"}})
	if !strings.HasPrefix(alone, "#cloud-config\nwrite_files:\n") || strings.Contains(alone, "runcmd") {
		t.Fatalf("user data = %q", alone)
	}

	// A node whose identity cannot be issued is never created.
	failing := newFakeDigitalOcean(t, routes(nil, []map[string]any{goodFirewall()}))
	refused := func(string) ([]byte, []byte, error) { return nil, nil, errors.New("CA expired") }
	if _, err := failing.adapter(func(c *SFUWindowConfig) { c.CaptureIdentity = refused }).Create(context.Background(), testWindowName); err == nil || errors.Is(err, ErrSFUWindowCreateUnknown) {
		t.Fatalf("Create = %v, want a definite refusal", err)
	}
	for _, request := range failing.requests {
		if request.Method == "POST" {
			t.Fatal("created a Droplet without its capture identity")
		}
	}
}
