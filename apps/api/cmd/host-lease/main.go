// The host lease lets one managed host at a time run an environment's API, Sync and tunnel. In systemd every one of
// those units requires this one: they start only after it holds the lease, and stop when it loses it.
package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/google/uuid"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/systemdnotify"
)

const (
	renewEvery = 5 * time.Second
	// A holder that has not renewed for this long is gone. It outlasts five missed renewals and a database failover.
	silence        = 30 * time.Second
	releaseTimeout = 5 * time.Second
	// The unit never restarts on this status (RestartPreventExitStatus), and the deployment controller reads it.
	exitAnotherHost = 75
	machineIDFile   = "/run/chalk/machine-id"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx); err != nil {
		slog.Error("host lease stopped", "event", "host_lease.stopped", "reason", err.Error())
		if errors.Is(err, postgres.ErrHostLeaseHeld) || errors.Is(err, postgres.ErrHostLeaseLost) {
			os.Exit(exitAnotherHost)
		}
		os.Exit(1)
	}
}

func run(ctx context.Context) error {
	holder, err := hostIdentity(machineIDFile)
	if err != nil {
		return err
	}
	url := os.Getenv(config.DatabaseURL)
	if url == "" {
		return fmt.Errorf("%s is not set", config.DatabaseURL)
	}
	pool, err := postgres.Open(ctx, config.DatabaseConfig{URL: url, MaxConns: 1})
	if err != nil {
		return err
	}
	defer pool.Close()
	lease := postgres.HostLease{Pool: pool, Holder: holder, StartID: uuid.NewString(), Renew: renewEvery, Silence: silence}
	err = hold(ctx, lease)
	// This also frees a lease claimed at the moment systemd stopped the unit, and changes nothing when another host holds it.
	releaseCtx, cancel := context.WithTimeout(context.Background(), releaseTimeout)
	defer cancel()
	if releaseErr := lease.Release(releaseCtx); releaseErr != nil {
		return errors.Join(err, fmt.Errorf("release the host lease: %w", releaseErr))
	}
	if ctx.Err() != nil {
		return nil
	}
	return err
}

func hold(ctx context.Context, lease postgres.HostLease) error {
	if err := lease.Claim(ctx); err != nil {
		return err
	}
	slog.Info("this host holds the lease", "event", "host_lease.held", "holder", lease.Holder)
	if err := systemdnotify.Ready(); err != nil {
		return err
	}
	return lease.Hold(ctx)
}

// hostIdentity names this machine the same way across restarts and reboots. systemd asks programs not to publish the
// machine ID itself, so it is hashed.
func hostIdentity(path string) (string, error) {
	contents, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("read the machine ID: %w", err)
	}
	id := strings.TrimSpace(string(contents))
	if len(id) != 32 {
		return "", errors.New("the machine ID is not 32 characters")
	}
	sum := sha256.Sum256([]byte("chalk-host-lease:" + id))
	return hex.EncodeToString(sum[:8]), nil
}
