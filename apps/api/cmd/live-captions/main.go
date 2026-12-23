// Command live-captions captions the calls of the SFU on this host. It shares the
// recorder capture worker's certificate, control plane and tap settings.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captionworker"
	"github.com/q9labs/chalk/apps/api/internal/mtls"
)

const controlTimeout = 5 * time.Second

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	worker, err := newWorker(logger)
	if err != nil {
		stop()
		fmt.Fprintln(os.Stderr, "live-captions:", err)
		os.Exit(1)
	}
	worker.Run(ctx)
}

func newWorker(logger *slog.Logger) (captionworker.Worker, error) {
	settings := map[string]string{}
	for _, name := range []string{
		"CHALK_RECORDER_CONTROL_PLANE_URL", "CHALK_RECORDER_WORKER_CERT", "CHALK_RECORDER_WORKER_KEY",
		"CHALK_RECORDER_SERVER_CA", "CHALK_RECORDER_SERVER_NAME", "SFU_CAPTURE_TAP_PATH", "SONIOX_API_KEY",
	} {
		if settings[name] = os.Getenv(name); settings[name] == "" {
			return captionworker.Worker{}, fmt.Errorf("%s is required", name)
		}
	}
	base, err := url.Parse(settings["CHALK_RECORDER_CONTROL_PLANE_URL"])
	if err != nil || base.Scheme != "https" || base.Host == "" {
		return captionworker.Worker{}, errors.New("CHALK_RECORDER_CONTROL_PLANE_URL must be an HTTPS origin")
	}
	transport, err := mtls.NewReloadingClientTransport(settings["CHALK_RECORDER_WORKER_CERT"], settings["CHALK_RECORDER_WORKER_KEY"], settings["CHALK_RECORDER_SERVER_CA"], settings["CHALK_RECORDER_SERVER_NAME"])
	if err != nil {
		return captionworker.Worker{}, fmt.Errorf("load worker certificate: %w", err)
	}
	provider := captionworker.Soniox{URL: captionworker.SonioxURL, Key: settings["SONIOX_API_KEY"]}
	if endpoint := os.Getenv("SONIOX_URL"); endpoint != "" {
		provider.URL = endpoint
	}
	return captionworker.Worker{
		Control:  captionworker.HTTPControl{Base: base, Client: &http.Client{Transport: transport, Timeout: controlTimeout}},
		Provider: provider,
		TapPath:  settings["SFU_CAPTURE_TAP_PATH"],
		Logger:   logger,
	}, nil
}
