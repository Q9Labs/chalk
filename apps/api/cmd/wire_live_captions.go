package main

import (
	"errors"
	"fmt"

	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/httpapi"
	"github.com/q9labs/chalk/apps/api/internal/livecaptions"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

// wireLiveCaptions leaves every caption route unmounted unless an operator listed a Space.
func (w *apiWiring) wireLiveCaptions() error {
	if len(w.cfg.LiveCaptionsSpaces) == 0 {
		return nil
	}
	if !w.cfg.ProviderBridge.Enabled {
		return errors.New(config.LiveCaptionsSpaces + " needs the private worker listener that the provider bridge opens")
	}
	environment := w.cfg.Observability.Environment
	verifier, err := workeridentity.NewVerifier(w.cfg.ProviderBridge.SPIFFETrustDomain, environment)
	if err != nil {
		return fmt.Errorf("configure caption worker identity: %w", err)
	}
	w.liveCaptions = livecaptions.New(w.cfg.LiveCaptionsSpaces, w.mediaPublicationService)
	w.options.LiveCaptions = httpapi.LiveCaptionsOptions{
		Viewers: w.liveCaptions, Work: w.liveCaptions, Verifier: verifier,
		WorkerOf: func(node string) utilities.ID { return workeridentity.ColocatedWorkerID(environment, node) },
	}
	return nil
}
