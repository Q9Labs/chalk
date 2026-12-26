package postgres

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/captureplan"
)

// errCapturePlanUndecided means the reads without a lock could not answer, so the locked path has to.
var errCapturePlanUndecided = errors.New("capture plan undecided")

// unchangedPlan is the newest stored plan when it still says what its source tables say, or ErrNoChange when the
// recorder has it already. The source is read first, so a mute committed before the call is in it and never matches
// the plan from before that mute, and the plan is read second, so a revision stored in between is the one returned.
// Every other case, a failed read included, is undecided: the locked path reads again and answers it.
func (r RecordingCapturePlanRepository) unchangedPlan(ctx context.Context, input captureplan.WaitInput) (captureplan.Plan, error) {
	source, err := r.queries.GetRecordingCapturePlanSource(ctx, capturePlanSourceParams(input))
	if err != nil {
		return captureplan.Plan{}, errCapturePlanUndecided
	}
	crowded, err := readCrowdedCapturePlanEntries(ctx, r.queries, &source)
	if err != nil {
		return captureplan.Plan{}, errCapturePlanUndecided
	}
	latest, err := r.queries.GetLatestRecordingCapturePlan(ctx, uuidString(string(input.PlanHandle)))
	if err != nil || validateStoredCapturePlan(latest, input) != nil {
		return captureplan.Plan{}, errCapturePlanUndecided
	}
	plan, same, err := storedPlanIfSame(source, input, latest, r.now().UTC())
	if err != nil || !same || plan.Revision() < input.AfterRevision {
		return captureplan.Plan{}, errCapturePlanUndecided
	}
	if crowded { // only now is it sure that the recorder records these people and not the others
		r.noteWhoIsLeftOut(ctx, source)
	}
	if plan.Revision() == input.AfterRevision {
		return captureplan.Plan{}, captureplan.ErrNoChange
	}
	return plan, nil
}

// storedPlanIfSame builds the plan that source describes and reports whether it is latest again. The call server reports
// its publications anew for much that changes no track, such as the echo of a mute, and a plan that differs from latest
// only in which report it was built from tells the recorder nothing. So the plan is built with latest's report.
func storedPlanIfSame(source sqlc.GetRecordingCapturePlanSourceRow, input captureplan.WaitInput, latest sqlc.RecordingCapturePlan, now time.Time) (captureplan.Plan, bool, error) {
	source.ProviderIncarnation, source.ProviderSequence = latest.ProviderIncarnation, latest.ProviderSequence
	plan, err := buildRecordingCapturePlan(source, input, latest.Revision, now)
	if err != nil {
		return captureplan.Plan{}, false, err
	}
	return plan, bytes.Equal(latest.PlanFingerprint, plan.FingerprintBytes()), nil
}

func capturePlanSourceParams(input captureplan.WaitInput) sqlc.GetRecordingCapturePlanSourceParams {
	return sqlc.GetRecordingCapturePlanSourceParams{
		JobID: uuid(input.JobID), AttemptCount: int32(input.AttemptCount),
		FencingGeneration: input.FencingGeneration, CaptureEpoch: int64(input.CaptureEpoch),
		EnvelopeDigest: input.EnvelopeDigest, LeaseToken: input.LeaseToken, LeaseOwner: input.LeaseOwner,
	}
}

// lockRecordingCapturePlanSource reads what a plan is built from. The plan handle and the job row stay locked until
// the transaction ends, so no other revision is stored and the lease cannot end before the plan is.
func lockRecordingCapturePlanSource(ctx context.Context, queries recordingCapturePlanQuerier, input captureplan.WaitInput) (sqlc.GetRecordingCapturePlanSourceRow, error) {
	if err := queries.LockRecordingCapturePlanHandle(ctx, string(input.PlanHandle)); err != nil {
		return sqlc.GetRecordingCapturePlanSourceRow{}, fmt.Errorf("lock capture plan handle: %w", err)
	}
	if err := queries.LockRecordingCapturePlanJob(ctx, uuid(input.JobID)); err != nil {
		return sqlc.GetRecordingCapturePlanSourceRow{}, fmt.Errorf("lock capture plan job: %w", err)
	}
	source, err := queries.GetRecordingCapturePlanSource(ctx, capturePlanSourceParams(input))
	if errors.Is(err, pgx.ErrNoRows) {
		return sqlc.GetRecordingCapturePlanSourceRow{}, captureplan.ErrPlanAuthorityMismatch
	}
	if err != nil {
		return sqlc.GetRecordingCapturePlanSourceRow{}, fmt.Errorf("read capture plan source: %w", err)
	}
	if _, err := readCrowdedCapturePlanEntries(ctx, queries, &source); err != nil {
		return sqlc.GetRecordingCapturePlanSourceRow{}, err
	}
	return source, nil
}
