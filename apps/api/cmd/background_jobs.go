package main

import (
	"context"
	"fmt"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/mcpauth"
	"github.com/q9labs/chalk/apps/api/internal/observability"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/transcriptionpreparation"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/webhooks"
)

// startBackgroundJobs starts the work that no request asks for. A stand-in, which serves for a minute while a deploy
// restarts the API, does none of it: a job it claimed would be cut off with it and wait for its lease to run out.
func (w *apiWiring) startBackgroundJobs(signalCtx context.Context) (serverResults, error) {
	if w.chalkSFU != nil {
		// Retires owed to the allocations Episodes left are paid until each node acknowledges.
		go w.mediaPlaneRegistry.RunRetirements(signalCtx)
	}
	go observability.RunMediaPlaneChangeRelay(signalCtx, postgres.NewChangeLedger(w.pool))
	dispatcherOwner, err := utilities.NewID()
	if err != nil {
		return serverResults{}, fmt.Errorf("create webhook dispatcher owner: %w", err)
	}
	dispatcher := webhooks.NewDispatcher(postgres.NewWebhookDispatchRepository(w.pool), w.webhookProtector, webhooks.NewDeliveryClient(nil), dispatcherOwner.String(), w.logger)
	results := serverResults{dispatcher: startWorker(signalCtx, dispatcher.Run)}
	deadlineScheduler := episodes.NewDeadlineScheduler(w.episodeRepository, w.cfg.DeadlineScheduler.Interval, w.cfg.DeadlineScheduler.Batch)
	results.deadlineScheduler = startWorker(signalCtx, deadlineScheduler.Run)
	if w.cfg.Capabilities.Recording {
		results.recordingMaintenance = startWorker(signalCtx, func(ctx context.Context) error {
			return w.recordingPipelineService.RunMaintenance(ctx, recordingpipeline.DefaultMaintenanceInterval)
		})
	}
	results.transcriptionPrep = w.startTranscriptionPreparation(signalCtx)
	if w.whiteboardCleanupScheduler != nil {
		results.whiteboardCleanup = startWorker(signalCtx, w.whiteboardCleanupScheduler.Run)
	}
	if w.presentingCleanupScheduler != nil {
		results.presentingCleanup = startWorker(signalCtx, w.presentingCleanupScheduler.Run)
	}
	if w.presentingReconcileScheduler != nil {
		results.presentingReconcile = startWorker(signalCtx, w.presentingReconcileScheduler.Run)
	}
	if w.chatCleanupScheduler != nil {
		results.chatCleanup = startWorker(signalCtx, w.chatCleanupScheduler.Run)
	}
	if w.recordingSourceCleanupScheduler != nil {
		results.recordingSourceCleanup = startWorker(signalCtx, w.recordingSourceCleanupScheduler.Run)
	}
	if w.publicInviteLifecycleScheduler != nil {
		results.publicInviteLifecycle = startWorker(signalCtx, w.publicInviteLifecycleScheduler.Run)
	}
	if w.oauth != nil {
		go w.oauth.RunExpiry(signalCtx, mcpauth.ExpiryInterval)
	}
	return results, nil
}

func startWorker(ctx context.Context, run func(context.Context) error) <-chan error {
	done := make(chan error, 1)
	go func() { done <- run(ctx) }()
	return done
}

// startTranscriptionPreparation runs this replica's transcription preparation
// workers, or returns nil when transcription or its render authority is off.
func (w *apiWiring) startTranscriptionPreparation(signalCtx context.Context) <-chan error {
	if !w.cfg.Capabilities.Transcription || w.options.RecorderRenderAuthority == nil || w.cfg.Transcription.PreparationWorkers <= 0 {
		return nil
	}
	return startWorker(signalCtx, func(ctx context.Context) error {
		return transcriptionpreparation.Run(ctx, w.recordingPipelineService, w.options.RecorderRenderAuthority, transcriptionpreparation.Config{
			Workers: w.cfg.Transcription.PreparationWorkers, Environment: w.cfg.Observability.Environment, Logger: w.logger,
		})
	})
}
