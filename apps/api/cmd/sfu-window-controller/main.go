// The window controller is separate from the API: the API only reads routing
// and never needs permission to create or delete a DigitalOcean Droplet.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"os"
	"os/signal"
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
	provider, control, policy, err := loadRuntime()
	if err != nil {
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

func reconcileContinuously(ctx context.Context, conn *pgx.Conn, reconciler *sfufleet.Reconciler) error {
	tick := time.NewTicker(sfufleet.ReconcileEvery)
	defer tick.Stop()
	notified := false
	for {
		pass, cancel := context.WithTimeout(ctx, time.Minute)
		result, err := reconciler.Reconcile(pass)
		cancel()
		if err == nil {
			slog.Info("SFU window plan", "booked_slots", result.PeakBookedSlots,
				"live_slots", result.LiveSlots, "standing_slots", result.StandingSlots, "standing_unavailable", result.StandingUnavailable, "required_nodes", result.RequiredNodes, "target_nodes", result.TargetNodes,
				"serving", result.Serving, "online", result.Online, "starting", result.Starting,
				"draining", result.Draining, "deleting", result.Deleting, "budget_limited", result.BudgetLimited)
			if !notified {
				if notifyErr := notifySystemdReady(); notifyErr != nil {
					slog.Warn("SFU window readiness notification failed", "reason", notifyErr)
				} else {
					notified = true
				}
			}
		} else if ctx.Err() == nil {
			slog.Warn("SFU window reconcile incomplete", "reason", err, "booked_slots", result.PeakBookedSlots,
				"live_slots", result.LiveSlots, "standing_slots", result.StandingSlots, "standing_unavailable", result.StandingUnavailable, "required_nodes", result.RequiredNodes, "target_nodes", result.TargetNodes,
				"serving", result.Serving, "online", result.Online, "starting", result.Starting,
				"draining", result.Draining, "deleting", result.Deleting, "budget_limited", result.BudgetLimited)
		}
		if conn.IsClosed() && ctx.Err() == nil {
			return errors.New("SFU window database connection and controller lease lost")
		}
		select {
		case <-ctx.Done():
			return nil
		case <-tick.C:
		}
	}
}

func verifiedDatabaseEndpoint(endpoint *pgconn.FallbackConfig) bool {
	if network, _ := pgconn.NetworkAddress(endpoint.Host, endpoint.Port); network == "unix" {
		return true
	}
	address, _ := netip.ParseAddr(endpoint.Host)
	return address.IsLoopback() || endpoint.TLSConfig != nil && !endpoint.TLSConfig.InsecureSkipVerify
}

func loadRuntime() (windowProvider, chalksfu.WindowControl, sfufleet.Policy, error) {
	var provider windowProvider
	var control chalksfu.WindowControl
	var policy sfufleet.Policy
	env := os.Getenv("CHALK_SFU_WINDOW_ENVIRONMENT")
	if env != "nightly" && env != "production" {
		return provider, control, policy, errors.New("CHALK_SFU_WINDOW_ENVIRONMENT must be nightly or production")
	}
	mode := os.Getenv("CHALK_SFU_WINDOW_MODE")
	if mode != "scale" && mode != "retire" {
		return provider, control, policy, errors.New("CHALK_SFU_WINDOW_MODE must be scale or retire")
	}
	policy.Application = os.Getenv(config.ChalkSFUApplicationID)
	policy.Retire = mode == "retire"

	snapshot, err := readNumber("CHALK_SFU_WINDOW_SNAPSHOT_ID", 0)
	if err != nil {
		return provider, control, policy, err
	}
	slots, err := readNumber("CHALK_SFU_WINDOW_STANDING_SLOTS", 0)
	if err != nil || slots < 1 || slots > 40 {
		return provider, control, policy, errors.New("set CHALK_SFU_WINDOW_STANDING_SLOTS to measured standing capacity (1 to 40 class slots)")
	}
	policy.Capacity = sfufleet.Capacity{StandingSlots: int(slots), SlotsPerNode: 4, SpareSlots: 4, MaxNodes: sfufleet.MaxWindowNodes}
	hours, err := readNumber("CHALK_SFU_WINDOW_BUDGET_NODE_HOURS", 3000)
	if err != nil || hours < 1 || hours > sfufleet.MaxBudgetNodeHours {
		return provider, control, policy, fmt.Errorf("CHALK_SFU_WINDOW_BUDGET_NODE_HOURS must be 1 to %d", sfufleet.MaxBudgetNodeHours)
	}
	policy.MonthlyNodeTime = time.Duration(hours) * time.Hour

	telemetry, state := digitalocean.NewSFUWindowTelemetry(os.Getenv("CHALK_RECORDER_OTLP_ENDPOINT"),
		os.Getenv("OTEL_EXPORTER_OTLP_METRICS_HEADERS"), os.Getenv("OTEL_EXPORTER_OTLP_LOGS_HEADERS"))
	logWindowTelemetry(slog.Default(), state)
	do, err := digitalocean.NewSFUWindow(digitalocean.SFUWindowConfig{
		Token:       os.Getenv("CHALK_SFU_WINDOW_PROVIDER_TOKEN"),
		OwnerTag:    "chalk-sfu-window-" + env,
		FirewallTag: "chalk-sfu-window-" + env + "-firewall",
		FirewallID:  os.Getenv("CHALK_SFU_WINDOW_FIREWALL_ID"),
		SnapshotID:  snapshot,
		Region:      os.Getenv("CHALK_SFU_WINDOW_REGION"),
		VPCUUID:     os.Getenv("CHALK_SFU_WINDOW_VPC_UUID"),
		Telemetry:   telemetry,
	})
	if err != nil {
		return provider, control, policy, fmt.Errorf("configure SFU window provider: %w", err)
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
		return provider, control, policy, err
	}
	if control, err = withStanding(control, sfu, &policy); err != nil {
		return provider, control, policy, err
	}
	return windowProvider{do}, control, policy, nil
}

// withStanding watches the standing nodes when they are listed, so a drained or unreachable standing node stops counting
// as capacity.
func withStanding(control chalksfu.WindowControl, sfu config.ChalkSFUConfig, policy *sfufleet.Policy) (chalksfu.WindowControl, error) {
	raw := os.Getenv(config.ChalkSFUNodes)
	if raw == "" {
		return control, nil
	}
	// Packet pressure reads a standby's budget with the cap API placement applies.
	budget, err := readNumber(config.ChalkSFUStandbyBudget, config.DefaultChalkSFUStandbyBudget)
	if err != nil || budget <= 0 {
		return control, fmt.Errorf("%s must be a positive integer", config.ChalkSFUStandbyBudget)
	}
	sfu.StandbyPacketBudget = int(budget)
	nodes, err := config.ParseChalkSFUNodes(raw)
	if err == nil {
		control, err = control.WithStanding(sfu, nodes)
	}
	if err != nil {
		return control, fmt.Errorf("configure standing SFU nodes: %w", err)
	}
	policy.Standing = control
	return control, nil
}

// logWindowTelemetry says once, at start, whether the window nodes this controller creates export their logs
// and metrics. Every new Episode goes to the emptiest node, which is a fresh window node while a window is open,
// so window nodes without log export leave every call of the window without SFU rows. The line names no value.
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

func (p windowProvider) Create(ctx context.Context, id string) (int64, bool, error) {
	providerID, err := p.SFUWindow.Create(ctx, id)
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
