package main

import (
	"context"
	"log/slog"

	"github.com/q9labs/chalk/apps/api/internal/adapters/digitalocean"
	"github.com/q9labs/chalk/apps/api/internal/observability"
	"github.com/q9labs/chalk/apps/api/internal/recorderfleet"
)

type observedReconciler struct {
	runner   reconcileRunner
	provider *digitalocean.RecorderFleet
	logger   *slog.Logger
	key      recorderfleet.PoolKey
	budget   *observability.ChangeGate[budgetState]
}

func (r observedReconciler) Reconcile(ctx context.Context) (recorderfleet.Result, error) {
	before := r.provider.RateLimitSnapshot()
	result, err := r.runner.Reconcile(ctx)
	after := r.provider.RateLimitSnapshot()
	state := budgetState{requests: after.Requests - before.Requests, remaining: budgetValue(after.Remaining), limit: budgetValue(after.Limit)}
	r.logger.Log(ctx, r.budget.Level(state), "recorder fleet provider budget",
		"environment", r.key.Environment,
		"role", r.key.Role,
		"provider_requests", after.Requests-before.Requests,
		"rate_limit_remaining", after.Remaining,
		"rate_limit_limit", after.Limit,
		"rate_limit_reset", after.ResetAt,
		"rate_limit_observed_at", after.ObservedAt,
	)
	return result, err
}
