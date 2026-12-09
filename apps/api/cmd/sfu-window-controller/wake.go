package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/observability"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
)

// wakeDebounce gathers a burst of new Episodes, such as a class block starting on the hour, into one pass.
const wakeDebounce = 500 * time.Millisecond

// reconcileContinuously passes at the pace the last result asks for, and sooner when a new Episode binds the Chalk
// SFU: the API notifies sfufleet.DemandChannel in the Episode's transaction, and this connection listens between
// passes. The connection runs one thing at a time, so it waits for notifications only while no pass is running;
// pgx keeps any that arrive during a pass for the next wait.
func reconcileContinuously(ctx context.Context, conn *pgx.Conn, reconciler *sfufleet.Reconciler) error {
	if err := listenForDemand(ctx, conn); err != nil {
		return err
	}
	notified := false
	plans := observability.NewChangeGate[planState](planHeartbeat)
	for {
		started := time.Now()
		pass, cancel := context.WithTimeout(ctx, time.Minute)
		result, err := reconciler.Reconcile(pass)
		cancel()
		logPass(plans, result, err, ctx.Err() != nil)
		if err == nil && !notified {
			if notifyErr := notifySystemdReady(); notifyErr != nil {
				slog.Warn("SFU window readiness notification failed", "reason", notifyErr)
			} else {
				notified = true
			}
		}
		if conn.IsClosed() && ctx.Err() == nil {
			return errors.New("SFU window database connection and controller lease lost")
		}
		if err := waitForWake(ctx, conn, started, result); err != nil || ctx.Err() != nil {
			return err
		}
	}
}

func listenForDemand(ctx context.Context, conn *pgx.Conn) error {
	if _, err := conn.Exec(ctx, "listen "+pgx.Identifier{sfufleet.DemandChannel}.Sanitize()); err != nil {
		return fmt.Errorf("listen for SFU window demand: %w", err)
	}
	return nil
}

// waitForWake returns when the result's next pass is due, or once a demand notification arrives, after wakeDebounce
// and no sooner than the result's spacing from the last pass start. It fails only when the connection does, which
// also loses the controller lease.
func waitForWake(ctx context.Context, conn *pgx.Conn, started time.Time, result sfufleet.Result) error {
	woke, err := waitForNotification(ctx, conn, started.Add(result.NextPass()))
	if !woke || err != nil {
		return err
	}
	due := started.Add(result.Spacing())
	if debounced := time.Now().Add(wakeDebounce); debounced.After(due) {
		due = debounced
	}
	// Drain the burst until the pass is due; the pass reads every Episode these notifications announced.
	for woke {
		if woke, err = waitForNotification(ctx, conn, due); err != nil {
			return err
		}
	}
	return nil
}

// waitForNotification reports whether a notification arrived before deadline. A timeout is not an error: pgx leaves
// the connection open when the wait's deadline passes.
func waitForNotification(ctx context.Context, conn *pgx.Conn, deadline time.Time) (bool, error) {
	if !time.Now().Before(deadline) {
		return false, nil
	}
	wait, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	if _, err := conn.WaitForNotification(wait); err != nil {
		if wait.Err() != nil {
			return false, nil
		}
		return false, fmt.Errorf("wait for SFU window demand: %w", err)
	}
	return true, nil
}

// planState is what a "SFU window plan" line reports. A pass that reproduces the last state says nothing new.
type planState struct {
	bookedSlots, liveSlots, standingSlots, standingUnavailable, requiredNodes, targetNodes int
	serving, online, starting, draining, deleting                                          int
	budgetLimited                                                                          bool
}

// planHeartbeat is how often an unchanged plan is still logged at Info.
const planHeartbeat = 5 * time.Minute

// logPass reports a pass. The first pass of a process always logs at Info: the deployment controller waits for
// a "SFU window plan" line from the new invocation before it accepts the release.
func logPass(plans *observability.ChangeGate[planState], result sfufleet.Result, err error, stopping bool) {
	attrs := []any{"booked_slots", result.PeakBookedSlots,
		"live_slots", result.LiveSlots, "standing_slots", result.StandingSlots, "standing_unavailable", result.StandingUnavailable,
		"required_nodes", result.RequiredNodes, "target_nodes", result.TargetNodes,
		"serving", result.Serving, "online", result.Online, "starting", result.Starting,
		"draining", result.Draining, "deleting", result.Deleting, "budget_limited", result.BudgetLimited}
	switch {
	case err == nil:
		state := planState{
			bookedSlots: result.PeakBookedSlots, liveSlots: result.LiveSlots, standingSlots: result.StandingSlots,
			requiredNodes: result.RequiredNodes, targetNodes: result.TargetNodes, serving: result.Serving, online: result.Online,
			starting: result.Starting, draining: result.Draining, deleting: result.Deleting,
			standingUnavailable: result.StandingUnavailable, budgetLimited: result.BudgetLimited,
		}
		slog.Log(context.Background(), plans.Level(state), "SFU window plan", attrs...)
	case !stopping:
		slog.Warn("SFU window reconcile incomplete", append([]any{"reason", err}, attrs...)...)
	}
}
