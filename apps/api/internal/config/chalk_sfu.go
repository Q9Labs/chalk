package config

import (
	"fmt"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
)

const (
	APIDirectURL               = "CHALK_API_DIRECT_URL"
	ChalkSFUEnabled            = "CHALK_SFU_ENABLED"
	ChalkSFUCaptureEnabled     = "CHALK_SFU_CAPTURE_ENABLED"
	ChalkSFUColocatedCapture   = "CHALK_SFU_COLOCATED_CAPTURE"
	ChalkSFUColocatedGraceSecs = "CHALK_SFU_COLOCATED_CAPTURE_GRACE_SECONDS"
	ChalkSFUNodes              = "CHALK_SFU_NODES"
	ChalkSFUHomeRegion         = "CHALK_SFU_HOME_REGION"
	ChalkSFUApplicationID      = "CHALK_SFU_APPLICATION_ID"
	ChalkSFUServerName         = "CHALK_SFU_SERVER_NAME"
	ChalkSFUCAFile             = "CHALK_SFU_CA_FILE"
	ChalkSFUClientCertFile     = "CHALK_SFU_CLIENT_CERT_FILE"
	ChalkSFUClientKeyFile      = "CHALK_SFU_CLIENT_KEY_FILE"
	ChalkSFUTimeoutMS          = "CHALK_SFU_TIMEOUT_MS"
	ChalkSFUSTUNURLs           = "CHALK_SFU_STUN_URLS"
	ChalkSFUNewEpisodes        = "CHALK_SFU_NEW_EPISODES"
	DefaultChalkSFUTimeoutMS   = int64(6000)
	// DefaultChalkSFUColocatedGraceSeconds is how long a capture waits for the healthy worker
	// beside its SFU node before an on-demand fleet worker may take it.
	DefaultChalkSFUColocatedGraceSeconds = int32(20)
)

// ChalkSFUNode is one standing SFU node. ID is the stable name Episode bindings record;
// ControlURL may change when the node's host changes. Region names where the node runs, such as
// sgp1 or fra1, so placement can put a call on a node near its caller; empty means unknown.
type ChalkSFUNode struct {
	ID         string
	ControlURL string
	Region     string
}

// ChalkSFUConfig points the API at the Chalk SFU. It is off by default: while
// Enabled is false the API does not issue media grants.
type ChalkSFUConfig struct {
	Enabled bool
	// CaptureEnabled lets the recorder reach the pool's nodes through the capture plane. It is
	// off by default and needs Enabled. Starting a recording on the Chalk SFU stays refused until
	// the milestone's last step removes that check.
	CaptureEnabled bool
	// ColocatedCaptureGrace turns on the capture worker that runs beside each node. Zero is off,
	// and then every capture goes to the on-demand fleet. A capture waits this long for the
	// healthy worker of its node, then the fleet may take it. It needs CaptureEnabled.
	ColocatedCaptureGrace time.Duration
	// ApplicationID names the SFU pool and goes into each Episode binding, so it
	// stays the same when hosts or certificates rotate.
	ApplicationID string
	// Nodes are the standing SFU nodes of the pool. Every node is an equal peer: placement
	// reads each node's budget from its /readyz and prefers the nodes in the region nearest the
	// caller. An Episode's binding names its node, so adding a node needs no migration and never
	// moves a live Episode.
	Nodes []ChalkSFUNode
	// HomeRegion is where a caller with no known country is placed first. Empty means the first static node's
	// region; a fleet whose standing nodes are all kept by the window controller, and so lists no static node,
	// must name it.
	HomeRegion     string
	ServerName     string
	CAFile         string
	ClientCertFile string
	ClientKeyFile  string
	STUNURLs       []string

	// DirectSignalingURL is the origin of the direct door (TLS proxy on the host) for the
	// signalling routes. Each Chalk SFU join advertises it as directSignalingUrl, so the SDK
	// can skip the Tunnel and fall back to the regular API URL. Empty turns it off for new
	// joins without a web deploy. CHALK_API_DIRECT_URL.
	DirectSignalingURL string

	// NewEpisodesPaused is the deploy-time floor of the kill switch, CHALK_SFU_NEW_EPISODES=off.
	// New Episodes are refused, and Episodes already on the Chalk SFU keep
	// running there. Turning the Chalk SFU off instead would also strand those live Episodes.
	// The live switch (media-settings new-episodes) pauses on top of this floor, with no restart.
	NewEpisodesPaused bool
	RequestTimeout    time.Duration
}

// LoadNewEpisodesPaused reads the kill switch. It is on unless set to off.
func LoadNewEpisodesPaused() (bool, error) {
	value := strings.ToLower(strings.TrimSpace(os.Getenv(ChalkSFUNewEpisodes)))
	switch value {
	case "", "on", "true":
		return false, nil
	case "off", "false":
		return true, nil
	default:
		return false, fmt.Errorf("%s must be on or off", ChalkSFUNewEpisodes)
	}
}

func loadChalkSFUConfig() (ChalkSFUConfig, error) {
	if !envBool(ChalkSFUEnabled) {
		return ChalkSFUConfig{}, nil
	}
	timeout, err := envMilliseconds(ChalkSFUTimeoutMS, DefaultChalkSFUTimeoutMS)
	if err != nil {
		return ChalkSFUConfig{}, err
	}
	if timeout <= 0 {
		return ChalkSFUConfig{}, fmt.Errorf("%s must be greater than zero", ChalkSFUTimeoutMS)
	}
	directURL, err := directSignalingURL(os.Getenv(APIDirectURL))
	if err != nil {
		return ChalkSFUConfig{}, err
	}
	newEpisodesPaused, err := LoadNewEpisodesPaused()
	if err != nil {
		return ChalkSFUConfig{}, err
	}
	colocatedGrace, err := loadColocatedCaptureGrace()
	if err != nil {
		return ChalkSFUConfig{}, err
	}
	config := ChalkSFUConfig{
		ColocatedCaptureGrace: colocatedGrace,
		Enabled:               true,
		NewEpisodesPaused:     newEpisodesPaused,
		DirectSignalingURL:    directURL,
		CaptureEnabled:        envBool(ChalkSFUCaptureEnabled),
		ApplicationID:         strings.TrimSpace(envOrDefault(ChalkSFUApplicationID, "")),
		ServerName:            strings.TrimSpace(envOrDefault(ChalkSFUServerName, "")),
		CAFile:                strings.TrimSpace(envOrDefault(ChalkSFUCAFile, "")),
		ClientCertFile:        strings.TrimSpace(envOrDefault(ChalkSFUClientCertFile, "")),
		ClientKeyFile:         strings.TrimSpace(envOrDefault(ChalkSFUClientKeyFile, "")),
		STUNURLs:              envList(ChalkSFUSTUNURLs),
		RequestTimeout:        timeout,
	}
	if err := loadChalkSFUDeployment(&config); err != nil {
		return ChalkSFUConfig{}, err
	}
	return config, nil
}

func loadChalkSFUDeployment(config *ChalkSFUConfig) error {
	required := []struct{ name, value string }{
		{ChalkSFUApplicationID, config.ApplicationID},
		{ChalkSFUServerName, config.ServerName},
		{ChalkSFUCAFile, config.CAFile},
		{ChalkSFUClientCertFile, config.ClientCertFile},
		{ChalkSFUClientKeyFile, config.ClientKeyFile},
	}
	for _, field := range required {
		if field.value == "" {
			return fmt.Errorf("%s must be set when %s is on", field.name, ChalkSFUEnabled)
		}
	}
	nodes, err := parseChalkSFUNodes(envList(ChalkSFUNodes))
	if err != nil {
		return err
	}
	config.Nodes = nodes
	config.HomeRegion = strings.TrimSpace(envOrDefault(ChalkSFUHomeRegion, ""))
	if config.HomeRegion != "" && !validRegion(config.HomeRegion) {
		return fmt.Errorf("%s must be a lowercase region slug, such as sgp1", ChalkSFUHomeRegion)
	}
	if len(nodes) == 0 && config.HomeRegion == "" {
		return fmt.Errorf("%s must list the static standing nodes, or %s must name the home region of a fleet whose standing nodes the window controller keeps", ChalkSFUNodes, ChalkSFUHomeRegion)
	}
	return nil
}

func loadColocatedCaptureGrace() (time.Duration, error) {
	if !envBool(ChalkSFUColocatedCapture) {
		return 0, nil
	}
	if !envBool(ChalkSFUCaptureEnabled) {
		return 0, fmt.Errorf("%s needs %s=true", ChalkSFUColocatedCapture, ChalkSFUCaptureEnabled)
	}
	seconds, err := envInt32(ChalkSFUColocatedGraceSecs, DefaultChalkSFUColocatedGraceSeconds)
	if err != nil {
		return 0, err
	}
	if seconds <= 0 {
		return 0, fmt.Errorf("%s must be greater than zero", ChalkSFUColocatedGraceSecs)
	}
	return time.Duration(seconds) * time.Second, nil
}

// ParseChalkSFUNodes reads a CHALK_SFU_NODES value, for commands that watch the same nodes as the API.
func ParseChalkSFUNodes(raw string) ([]ChalkSFUNode, error) {
	entries := make([]string, 0)
	for _, entry := range strings.Split(raw, ",") {
		if entry = strings.TrimSpace(entry); entry != "" {
			entries = append(entries, entry)
		}
	}
	return parseChalkSFUNodes(entries)
}

// parseChalkSFUNodes reads "id=https://host:port" or "id@region=https://host:port" entries. IDs
// must be unique and valid binding node names, regions lowercase slugs, and every URL absolute https
// without query or fragment. A legacy "standby:" or "primary:" role prefix is read and dropped, so a
// deploy does not have to wait for the stored CHALK_SFU_NODES value to lose it: every node is an
// equal peer.
func parseChalkSFUNodes(entries []string) ([]ChalkSFUNode, error) {
	nodes := make([]ChalkSFUNode, 0, len(entries))
	seen := map[string]bool{}
	for _, entry := range entries {
		id, controlURL, found := strings.Cut(entry, "=")
		id, controlURL = strings.TrimSpace(id), strings.TrimSpace(controlURL)
		if prefix, rest, hasRole := strings.Cut(id, ":"); hasRole {
			if prefix != "standby" && prefix != "primary" {
				return nil, fmt.Errorf("%s entry %q has an unknown prefix %q", ChalkSFUNodes, entry, prefix)
			}
			id = rest
		}
		id, region, hasRegion := strings.Cut(id, "@")
		if hasRegion && !validRegion(region) {
			return nil, fmt.Errorf("%s node %q must name its region as a lowercase slug, such as sfu-b@fra1", ChalkSFUNodes, id)
		}
		if !found || !mediaplane.ValidNodeID(id) {
			return nil, fmt.Errorf("%s entry %q must be id=https://host:port or id@region=https://host:port with a lowercase id", ChalkSFUNodes, entry)
		}
		if seen[id] {
			return nil, fmt.Errorf("%s names node %q twice", ChalkSFUNodes, id)
		}
		seen[id] = true
		parsed, err := url.Parse(controlURL)
		if err != nil || parsed.Scheme != "https" || parsed.Host == "" || parsed.RawQuery != "" || parsed.Fragment != "" {
			return nil, fmt.Errorf("%s node %q must have an absolute https URL without query or fragment", ChalkSFUNodes, id)
		}
		nodes = append(nodes, ChalkSFUNode{ID: id, ControlURL: controlURL, Region: region})
	}
	return nodes, nil
}

// validRegion accepts a provider's region name: 1 to 32 lowercase letters, digits or '-', starting
// with a letter, such as sgp1, fra1 or me-dubai-1.
func validRegion(region string) bool {
	return len(region) <= 32 && mediaplane.ValidNodeID(region)
}

// directSignalingURL accepts empty (off) or an https origin: the SDK appends the route path to it.
func directSignalingURL(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", nil
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
		return "", fmt.Errorf("%s must be an https origin without a path", APIDirectURL)
	}
	return "https://" + u.Host, nil
}
