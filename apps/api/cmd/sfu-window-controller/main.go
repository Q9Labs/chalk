// The window controller is separate from the API: the API only reads routing
// and never needs permission to create or delete a DigitalOcean Droplet.
package main

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"os"
	"os/signal"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/q9labs/chalk/apps/api/internal/adapters/chalksfu"
	"github.com/q9labs/chalk/apps/api/internal/adapters/digitalocean"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/observability"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

const controllerLease = 0x4348414c4b534655

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	telemetry, err := observability.StartWorker(ctx, "chalk-sfu-window-controller", os.Getenv, os.Stderr)
	if err == nil {
		err = run(ctx)
		telemetry.Close("sfu-window-controller", os.Stderr)
	}
	if err != nil {
		slog.Error("SFU window controller stopped", "reason", err)
		os.Exit(1)
	}
}

func run(ctx context.Context) error {
	provider, control, policy, capture, err := loadRuntime()
	if err != nil {
		return err
	}
	if err := requireSnapshotRegions(ctx, provider); err != nil {
		return err
	}
	conn, err := connectControllerDatabase(ctx)
	if err != nil {
		return err
	}
	defer conn.Close(context.Background())
	store, err := postgres.NewSFUWindowStore(conn, os.Getenv("CHALK_SFU_WINDOW_FIREWALL_ID"))
	if err != nil {
		return err
	}
	if capture != "" {
		store = store.WithCaptureWorkers(capture)
	}
	reconciler, err := sfufleet.NewReconciler(policy, store, provider, control)
	if err != nil {
		return err
	}
	return reconcileContinuously(ctx, conn, reconciler)
}

func notifySystemdReady() error {
	endpoint := os.Getenv("NOTIFY_SOCKET")
	if endpoint == "" {
		return nil
	}
	if strings.HasPrefix(endpoint, "@") {
		endpoint = "\x00" + endpoint[1:]
	}
	conn, err := net.DialUnix("unixgram", nil, &net.UnixAddr{Name: endpoint, Net: "unixgram"})
	if err != nil {
		return fmt.Errorf("connect to systemd notification socket: %w", err)
	}
	defer conn.Close()
	if _, err := conn.Write([]byte("READY=1")); err != nil {
		return fmt.Errorf("write systemd readiness notification: %w", err)
	}
	return nil
}

func connectControllerDatabase(ctx context.Context) (*pgx.Conn, error) {
	db, err := pgx.ParseConfig(os.Getenv("CHALK_SFU_WINDOW_DATABASE_URL"))
	if err != nil || os.Getenv("CHALK_SFU_WINDOW_DATABASE_URL") == "" {
		return nil, errors.New("set CHALK_SFU_WINDOW_DATABASE_URL to a direct database connection")
	}
	if !verifiedDatabaseEndpoint(&pgconn.FallbackConfig{Host: db.Host, TLSConfig: db.TLSConfig}) {
		return nil, errors.New("SFU window database requires verify-full TLS for remote connections")
	}
	for _, fallback := range db.Fallbacks {
		if !verifiedDatabaseEndpoint(fallback) {
			return nil, errors.New("SFU window database requires verify-full TLS for remote fallbacks")
		}
	}
	db.ConnectTimeout = 5 * time.Second
	db.RuntimeParams["application_name"] = "chalk-sfu-window-controller"
	db.RuntimeParams["synchronous_commit"] = "on"
	db.RuntimeParams["statement_timeout"] = "5s"
	db.RuntimeParams["lock_timeout"] = "2s"
	conn, err := pgx.ConnectConfig(ctx, db)
	if err != nil {
		return nil, errors.New("connect to the SFU window database")
	}
	var acquired bool
	if err := conn.QueryRow(ctx, "select pg_try_advisory_lock($1::bigint)", controllerLease).Scan(&acquired); err != nil || !acquired {
		_ = conn.Close(context.Background())
		return nil, errors.New("acquire the SFU window controller lease")
	}
	return conn, nil
}

func verifiedDatabaseEndpoint(endpoint *pgconn.FallbackConfig) bool {
	if network, _ := pgconn.NetworkAddress(endpoint.Host, endpoint.Port); network == "unix" {
		return true
	}
	address, _ := netip.ParseAddr(endpoint.Host)
	return address.IsLoopback() || endpoint.TLSConfig != nil && !endpoint.TLSConfig.InsecureSkipVerify
}

// loadRuntime also returns the worker identity environment of the capture workers beside window nodes, empty when the
// controller has no capture CA and its nodes run none.
func loadRuntime() (windowProvider, chalksfu.WindowControl, sfufleet.Policy, string, error) {
	var provider windowProvider
	var control chalksfu.WindowControl
	var policy sfufleet.Policy
	env := os.Getenv("CHALK_SFU_WINDOW_ENVIRONMENT")
	if env != "nightly" && env != "production" {
		return provider, control, policy, "", errors.New("CHALK_SFU_WINDOW_ENVIRONMENT must be nightly or production")
	}
	issuer, err := loadCaptureIssuer(env)
	if err != nil {
		return provider, control, policy, "", err
	}
	var captureIdentity func(string) ([]byte, []byte, error)
	capture := ""
	if issuer != nil {
		captureIdentity, capture = issuer.Issue, env
	}
	mode := os.Getenv("CHALK_SFU_WINDOW_MODE")
	if mode != "scale" && mode != "retire" {
		return provider, control, policy, "", errors.New("CHALK_SFU_WINDOW_MODE must be scale or retire")
	}
	policy.Application = os.Getenv(config.ChalkSFUApplicationID)
	policy.Retire = mode == "retire"

	snapshot, err := readNumber("CHALK_SFU_WINDOW_SNAPSHOT_ID", 0)
	if err != nil {
		return provider, control, policy, "", err
	}
	policy.Capacity = sfufleet.Capacity{MaxNodes: sfufleet.MaxWindowNodes, NodeBudget: chalksfu.WindowPacketBudget}
	hours, err := readNumber("CHALK_SFU_WINDOW_BUDGET_NODE_HOURS", 3000)
	if err != nil || hours < 1 || hours > sfufleet.MaxBudgetNodeHours {
		return provider, control, policy, "", fmt.Errorf("CHALK_SFU_WINDOW_BUDGET_NODE_HOURS must be 1 to %d", sfufleet.MaxBudgetNodeHours)
	}
	policy.MonthlyNodeTime = time.Duration(hours) * time.Hour

	standingVPCs, err := parseStandingRegions(os.Getenv(standingRegionsSetting))
	if err != nil {
		return provider, control, policy, "", err
	}
	for region := range standingVPCs {
		policy.StandingRegions = append(policy.StandingRegions, region)
	}
	slices.Sort(policy.StandingRegions)

	telemetry, state := digitalocean.NewSFUWindowTelemetry(os.Getenv("CHALK_RECORDER_OTLP_ENDPOINT"),
		os.Getenv("OTEL_EXPORTER_OTLP_METRICS_HEADERS"), os.Getenv("OTEL_EXPORTER_OTLP_LOGS_HEADERS"))
	logWindowTelemetry(slog.Default(), state)
	do, err := digitalocean.NewSFUWindow(digitalocean.SFUWindowConfig{
		Token:           os.Getenv("CHALK_SFU_WINDOW_PROVIDER_TOKEN"),
		OwnerTag:        "chalk-sfu-window-" + env,
		FirewallTag:     "chalk-sfu-window-" + env + "-firewall",
		FirewallID:      os.Getenv("CHALK_SFU_WINDOW_FIREWALL_ID"),
		SnapshotID:      snapshot,
		Region:          os.Getenv("CHALK_SFU_WINDOW_REGION"),
		VPCUUID:         os.Getenv("CHALK_SFU_WINDOW_VPC_UUID"),
		StandingVPCs:    standingVPCs,
		Telemetry:       telemetry,
		CaptureIdentity: captureIdentity,
	})
	if err != nil {
		return provider, control, policy, "", fmt.Errorf("configure SFU window provider: %w", err)
	}
	sfu := config.ChalkSFUConfig{
		ApplicationID:  policy.Application,
		ServerName:     os.Getenv(config.ChalkSFUServerName),
		CAFile:         os.Getenv(config.ChalkSFUCAFile),
		ClientCertFile: os.Getenv(config.ChalkSFUClientCertFile),
		ClientKeyFile:  os.Getenv(config.ChalkSFUClientKeyFile),
		RequestTimeout: 4 * time.Second,
	}
	if control, err = chalksfu.NewWindowControl(sfu, os.Getenv("CHALK_SFU_WINDOW_REVISION")); err != nil {
		return provider, control, policy, "", err
	}
	if control, err = withStanding(control, sfu, &policy); err != nil {
		return provider, control, policy, "", err
	}
	return windowProvider{do}, control, policy, capture, nil
}

// The capture CA's settings in controller.env.
const captureCACertificate, captureCAKey = "CHALK_SFU_WINDOW_CAPTURE_CA_CERT", "CHALK_SFU_WINDOW_CAPTURE_CA_KEY"

// windowCaptureIdentityLifetime is how long a window node's capture worker certificate lasts. Nothing renews it: a node
// stops taking Episodes at sfufleet.MaxWindowNodeAge, a day before it expires, and its worker registration is revoked
// when the node is deleted.
const windowCaptureIdentityLifetime = 7 * 24 * time.Hour

// A node must not outlive its worker's identity: this fails to compile when the identity lasts less than a day past
// the age at which a window node drains.
const _ = uint64(windowCaptureIdentityLifetime - sfufleet.MaxWindowNodeAge - 24*time.Hour)

// loadCaptureIssuer reads the capture CA the controller signs each window node's capture worker identity with, as
// infrastructure/sfu/certs does for a standing node. controller.env holds the certificate and key PEM files, each
// base64-encoded on one line. Both or neither: without them the nodes run no capture worker and the fleet takes their
// captures. No error quotes a value, because the key is a secret.
func loadCaptureIssuer(env string) (*workeridentity.ColocatedIssuer, error) {
	pair := [2][]byte{}
	for index, name := range []string{captureCACertificate, captureCAKey} {
		decoded, err := base64.StdEncoding.DecodeString(os.Getenv(name))
		if err != nil {
			return nil, fmt.Errorf("%s is not base64", name)
		}
		pair[index] = decoded
	}
	if (len(pair[0]) == 0) != (len(pair[1]) == 0) {
		return nil, fmt.Errorf("set both %s and %s, or neither", captureCACertificate, captureCAKey)
	}
	if len(pair[0]) == 0 {
		return nil, nil
	}
	issuer, err := workeridentity.NewColocatedIssuer(pair[0], pair[1], "chalkmeet.com", env, windowCaptureIdentityLifetime)
	if err != nil {
		return nil, fmt.Errorf("configure window capture identities: %w", err)
	}
	return issuer, nil
}

// withStanding watches the static standing nodes, whose live /readyz headroom is the plan's first supply. Some
// standing room is required, static or kept by this controller: without it the plan would see none and keep a window
// node open for every class.
func withStanding(control chalksfu.WindowControl, sfu config.ChalkSFUConfig, policy *sfufleet.Policy) (chalksfu.WindowControl, error) {
	nodes, err := config.ParseChalkSFUNodes(os.Getenv(config.ChalkSFUNodes))
	if err == nil && len(nodes) == 0 && len(policy.StandingRegions) == 0 {
		err = fmt.Errorf("set %s to the static standing nodes, as the API lists them, or %s", config.ChalkSFUNodes, standingRegionsSetting)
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

func logWindowTelemetry(logger *slog.Logger, state digitalocean.SFUWindowTelemetryState) {
	level := slog.LevelInfo
	if !state.Logs {
		level = slog.LevelWarn
	}
	attrs := []any{"event", "sfu_window.telemetry", "logs_export", state.Logs, "metrics_export", state.Metrics}
	if state.Reason != "" {
		attrs = append(attrs, "reason", state.Reason)
	}
	logger.Log(context.Background(), level, "SFU window node telemetry", attrs...)
}

type windowProvider struct{ *digitalocean.SFUWindow }

func (p windowProvider) Observe(ctx context.Context, id string) (sfufleet.Droplet, bool, error) {
	droplet, found, err := p.SFUWindow.Observe(ctx, id)
	return sfufleet.Droplet(droplet), found, err
}

func (p windowProvider) Inspect(ctx context.Context, id string, providerID int64) (sfufleet.Droplet, bool, error) {
	droplet, found, err := p.SFUWindow.Inspect(ctx, id, providerID)
	return sfufleet.Droplet(droplet), found, err
}

func (p windowProvider) Create(ctx context.Context, id, region string) (int64, bool, error) {
	providerID, err := p.SFUWindow.CreateIn(ctx, id, region)
	return providerID, err == nil || errors.Is(err, digitalocean.ErrSFUWindowCreateUnknown) ||
		errors.Is(err, digitalocean.ErrSFUWindowExists), err
}

func readNumber(name string, fallback int64) (int64, error) {
	value := os.Getenv(name)
	if value == "" {
		return fallback, nil
	}
	number, err := strconv.ParseInt(value, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("%s must be an integer", name)
	}
	return number, nil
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
