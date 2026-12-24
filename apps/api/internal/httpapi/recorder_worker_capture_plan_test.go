package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/recorderprotocol"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

// stubCapturePlans answers with err, or with a plan when there is none.
type stubCapturePlans struct{ err error }

func (s stubCapturePlans) Wait(_ context.Context, input captureplan.WaitInput) (captureplan.Change, error) {
	if s.err != nil {
		return captureplan.Change{}, s.err
	}
	plan, err := captureplan.NewPlan(captureplan.PlanInput{
		Authority: input.Authority(), Revision: 1, LayoutProfile: captureplan.LayoutProfileComposite720PV1, ParticipantLimit: captureplan.MaximumParticipants,
		InputBitrateBPS: captureplan.MaximumInputBitrateBPS, EffectiveDeadline: time.Now().Add(time.Hour), StopState: captureplan.StopStateRunning,
	})
	return captureplan.Change{Plan: plan}, err
}

// A worker takes an answer without this header for one of an earlier release, and then asks 15 times as often.
func TestEveryAnswerAboutACapturePlanSaysThatTrackEndsAreKnown(t *testing.T) {
	id := func() string {
		id, err := utilities.NewID()
		if err != nil {
			t.Fatal(err)
		}
		return id.String()
	}
	worker, err := utilities.ParseID(id())
	if err != nil {
		t.Fatal(err)
	}
	body, err := json.Marshal(recorderprotocol.CapturePlanWaitRequest{
		PlanHandle: id(), TenantID: id(), SpaceID: id(), EpisodeID: id(), RecordingID: id(), JobID: id(),
		AttemptCount: 1, FencingGeneration: 1, CaptureEpoch: 1, EnvelopeDigest: strings.Repeat("ab", 32),
		LeaseToken: "lease", LeaseExpiresAt: time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano), WaitMilliseconds: 1000,
	})
	if err != nil {
		t.Fatal(err)
	}
	for name, test := range map[string]struct {
		err    error
		status int
	}{
		"a plan":     {nil, http.StatusOK},
		"no change":  {captureplan.ErrWaitTimeout, http.StatusNoContent},
		"stale plan": {captureplan.ErrStalePlan, http.StatusConflict},
		"a failure":  {errors.New("the database is away"), http.StatusInternalServerError},
	} {
		request := httptest.NewRequest(http.MethodPost, recorderprotocol.RoutePlansWait.Path(), strings.NewReader(string(body)))
		recorder := httptest.NewRecorder()
		identity := workeridentity.Identity{WorkerID: worker, Role: workeridentity.RoleCapture}
		requireRecorderWorker(stubRecorderWorkerVerifier{identity: identity}, recorderWorkerCapturePlanWaitHandler(stubCapturePlans{test.err}, nil)).ServeHTTP(recorder, request)
		if recorder.Code != test.status {
			t.Errorf("%s: status %d, want %d: %s", name, recorder.Code, test.status, recorder.Body)
		}
		if recorder.Header().Get(recorderprotocol.HeaderTrackEnds) == "" {
			t.Errorf("%s: the answer lacks %s", name, recorderprotocol.HeaderTrackEnds)
		}
	}
}
