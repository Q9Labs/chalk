package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/providerbridge"
)

type serverResults struct {
	server                 <-chan error
	providerBridge         <-chan error
	dispatcher             <-chan error
	deadlineScheduler      <-chan error
	recordingMaintenance   <-chan error
	presentingCleanup      <-chan error
	presentingReconcile    <-chan error
	whiteboardCleanup      <-chan error
	chatCleanup            <-chan error
	recordingSourceCleanup <-chan error
	publicInviteLifecycle  <-chan error
	transcriptionPrep      <-chan error
}

func (w *apiWiring) serve(server *http.Server) error {
	signalCtx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	defer startEvidenceRelay(signalCtx, w.telemetryLedger, w.evidenceSink, w.logger)()
	results, err := w.startServersAndWorkers(signalCtx, server)
	if err != nil {
		return err
	}
	return w.awaitShutdown(signalCtx, stop, server, results)
}

func (w *apiWiring) startServersAndWorkers(signalCtx context.Context, server *http.Server) (serverResults, error) {
	if w.chalkSFU != nil {
		// Placement reads node load from these probes; the first round ends before the server takes a request.
		w.chalkSFU.Probe(signalCtx)
		go w.chalkSFU.Watch(signalCtx)
		// Chalk SFU nodes forward a source only while the API renews its grant.
		go providerbridge.NewSourceLeases(postgres.NewSourceGrants(w.pool), w.chalkNodes, providerbridge.LeasePassNodesOf(w.chalkSFU.Nodes)).Run(signalCtx)
	}
	if w.capturePlanWake != nil {
		// One LISTEN connection per process wakes every capture plan wait.
		go w.capturePlanWake.Run(signalCtx)
	}
	var results serverResults
	if !w.cfg.API.StandIn {
		var err error
		if results, err = w.startBackgroundJobs(signalCtx); err != nil {
			return serverResults{}, err
		}
	}
	if w.providerBridgeServer != nil {
		var err error
		results.providerBridge, err = w.providerBridgeServer.Start()
		if err != nil {
			return serverResults{}, fmt.Errorf("start provider bridge listener: %w", err)
		}
		w.logger.Info("provider bridge listening", "event", "provider_bridge.listening", "address", w.providerBridgeServer.Address())
	}

	serverErr := make(chan error, 1)
	go func() {
		w.logger.Info("api listening", "event", "api.listening", "address", w.cfg.API.Address)

		err := server.ListenAndServe()
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			w.logger.Error("api listen failed", "event", "api.listen_failed", "error", err.Error())
			serverErr <- err
			return
		}

		serverErr <- nil
	}()
	results.server = serverErr
	return results, nil
}

func (w *apiWiring) awaitShutdown(signalCtx context.Context, stop context.CancelFunc, server *http.Server, results serverResults) error {
	var runErr error
	select {
	case err := <-results.server:
		runErr = err
		results.server = nil
	case err := <-results.providerBridge:
		runErr = err
		results.providerBridge = nil
		if err != nil {
			w.logger.Error("provider bridge listen failed", "event", "provider_bridge.listen_failed", "error", err.Error())
		}
	case err := <-results.dispatcher:
		runErr = err
		results.dispatcher = nil
	case err := <-results.deadlineScheduler:
		runErr = err
	case err := <-results.recordingMaintenance:
		runErr = err
		results.recordingMaintenance = nil

	case err := <-results.presentingReconcile:
		runErr = err
		results.presentingReconcile = nil
	case err := <-results.whiteboardCleanup:
		runErr = err
		results.whiteboardCleanup = nil
	case err := <-results.chatCleanup:
		runErr = err
		results.chatCleanup = nil
	case err := <-results.recordingSourceCleanup:
		runErr = err
		results.recordingSourceCleanup = nil
	case err := <-results.publicInviteLifecycle:
		runErr = err
		results.publicInviteLifecycle = nil
	case err := <-results.transcriptionPrep:
		runErr = err
		results.transcriptionPrep = nil
	case <-signalCtx.Done():
	}
	stop()

	if err := w.shutdownServers(server); err != nil {
		return err
	}
	return results.drain(runErr)
}

func (w *apiWiring) shutdownServers(server *http.Server) error {
	shutdownStartedAt := time.Now()
	w.logger.Info("api shutdown requested", "event", "api.shutdown_requested")
	// Allow in-flight synchronous email delivery and its uniform response window
	// to finish before releasing the API dependencies.
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	if err := server.Shutdown(shutdownCtx); err != nil {
		w.logger.Error("api shutdown failed", "event", "api.shutdown_failed", "error", err.Error())
		return fmt.Errorf("shutdown server: %w", err)
	}
	if w.providerBridgeServer != nil {
		if err := w.providerBridgeServer.Shutdown(shutdownCtx); err != nil {
			w.logger.Error("provider bridge shutdown failed", "event", "provider_bridge.shutdown_failed", "error", err.Error())
			return fmt.Errorf("shutdown provider bridge server: %w", err)
		}
		w.logger.Info("provider bridge shutdown complete", "event", "provider_bridge.shutdown_complete")
	}

	w.logger.Info("api shutdown complete",
		"event", "api.shutdown_complete",
		"duration_ms", float64(time.Since(shutdownStartedAt).Microseconds())/1000,
	)
	return nil
}

func (results serverResults) drain(runErr error) error {
	for _, done := range []<-chan error{
		results.server, results.providerBridge, results.whiteboardCleanup,
		results.chatCleanup, results.recordingSourceCleanup, results.publicInviteLifecycle,
		results.recordingMaintenance, results.transcriptionPrep, results.dispatcher,
	} {
		if done != nil {
			if err := <-done; runErr == nil {
				runErr = err
			}
		}
	}
	return runErr
}
