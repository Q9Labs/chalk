package recorderworker

import (
	"bytes"
	"context"
	"encoding/hex"
	"fmt"
	"net/http"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/recorderprotocol"
)

func (c *ControlPlaneClient) WaitForPlan(ctx context.Context, input captureplan.WaitInput) (captureplan.Change, error) {
	if err := input.Validate(time.Now().UTC()); err != nil {
		return captureplan.Change{}, fmt.Errorf("%w: plan wait: %v", ErrInvalidControlPlaneRequest, err)
	}
	payload := recorderprotocol.CapturePlanWaitRequest{
		PlanHandle: string(input.PlanHandle), TenantID: input.TenantID.String(), SpaceID: input.SpaceID.String(),
		EpisodeID: input.EpisodeID.String(), RecordingID: input.RecordingID.String(), JobID: input.JobID.String(),
		AttemptCount: input.AttemptCount, FencingGeneration: input.FencingGeneration,
		CaptureEpoch: int64(input.CaptureEpoch), EnvelopeDigest: hex.EncodeToString(input.EnvelopeDigest),
		LeaseToken: input.LeaseToken, LeaseExpiresAt: input.LeaseExpiresAt.UTC().Format(time.RFC3339Nano),
		AfterRevision: int64(input.AfterRevision), WaitMilliseconds: input.MaxWait.Milliseconds(),
	}
	body, status, header, err := c.doRequest(ctx, http.MethodPost, recorderprotocol.RoutePlansWait.Path(), payload, ControlPlaneResponseLimit, false)
	if err != nil {
		return captureplan.Change{}, err
	}
	untimed := header.Get(recorderprotocol.HeaderTrackEnds) == ""
	if status == http.StatusNoContent {
		return captureplan.Change{}, NoChangeError{Untimed: untimed}
	}
	var response recorderprotocol.CapturePlanResponse
	if err := decodeBoundedJSON(body, &response, ControlPlaneResponseLimit); err != nil {
		return captureplan.Change{}, ProtocolError{Err: err}
	}
	change, err := response.Change()
	if err != nil {
		return captureplan.Change{}, ProtocolError{Err: err}
	}
	if err := verifyPlanAuthority(change.Plan, input); err != nil {
		return captureplan.Change{}, err
	}
	change.Untimed = untimed
	return change, nil
}

func verifyPlanAuthority(plan captureplan.Plan, input captureplan.WaitInput) error {
	actual := plan.Authority()
	expected := input.Authority()
	if actual.PlanHandle != expected.PlanHandle || actual.TenantID != expected.TenantID || actual.SpaceID != expected.SpaceID || actual.EpisodeID != expected.EpisodeID || actual.RecordingID != expected.RecordingID || actual.JobID != expected.JobID || actual.AttemptCount != expected.AttemptCount || actual.FencingGeneration != expected.FencingGeneration || actual.CaptureEpoch != expected.CaptureEpoch || !bytes.Equal(actual.EnvelopeDigest, expected.EnvelopeDigest) {
		return ProtocolError{Err: protocolCheck("plan response authority mismatch")}
	}
	return nil
}
