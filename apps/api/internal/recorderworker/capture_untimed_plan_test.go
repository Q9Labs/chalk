package recorderworker

import (
	"bytes"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/recorderprotocol"
)

// After a rollback the API is of an earlier release and does not say when a track ended. The recording then misses
// little before a mute and at its end, and still has nothing from after the mute, although the client goes on sending.
func TestAnUntimedAPICostsLittleSoundAndStoresNoneAfterAMute(t *testing.T) {
	t.Parallel()
	const lostAtMost = 600 * time.Millisecond
	for name, test := range map[string]struct {
		rolledBack bool // in the middle of the recording
		cutOff     bool // the rollback also ends the question that is waiting, and refuses the next ones for a moment
		stop       bool // the recording stops instead of a mute
	}{
		"mute": {}, "stop": {stop: true}, "mute after a rollback": {rolledBack: true}, "stop after a rollback": {rolledBack: true, stop: true},
		"mute after a rollback with an outage": {rolledBack: true, cutOff: true}, "stop after a rollback with an outage": {rolledBack: true, cutOff: true, stop: true},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			capture := startReviewedCaptureWith(t, func(plans *tapTestPlans) { plans.untimed.Store(!test.rolledBack) })
			if test.rolledBack {
				time.Sleep(700 * time.Millisecond)
				capture.plans.untimed.Store(true)
				if test.cutOff {
					capture.plans.away.Store(true)
					time.Sleep(outageRetry)
					capture.plans.away.Store(false)
				} else {
					time.Sleep(captureplan.WakeFallback) // until the question that is waiting is answered
				}
			}
			time.Sleep(1300 * time.Millisecond)
			sent := capture.sfu.sent(capture.alice)
			if test.stop {
				capture.change(t, 2, captureplan.StopStateRequested, capture.alice, capture.bob)
			} else {
				capture.change(t, 2, captureplan.StopStateRunning, capture.bob)
				time.Sleep(time.Second)
				capture.change(t, 3, captureplan.StopStateRequested, capture.bob)
			}
			capture.waitDone(t)
			alice, bob := capture.saved(t, capture.alice), capture.saved(t, capture.bob)
			wantNoneMissing(t, "alice", alice)
			wantNoneMissing(t, "bob", bob)
			if len(alice) == 0 {
				t.Fatal("the recording has nothing of alice")
			}
			last := alice[len(alice)-1]
			// Two packets may arrive between the count and the change.
			if last > sent+2 {
				t.Fatalf("the recording has %d packets sent after the change", last-sent)
			}
			if lost := time.Duration(sent-min(sent, last)) * tapTestPacketInterval; lost > lostAtMost {
				t.Fatalf("the recording lost the last %v, want at most %v", lost, lostAtMost)
			}
		})
	}
}

// Only an answer without times makes the worker ask more often. An API that is away or fails must not get 15 times the
// questions, and one that says the times again gets them at the usual pace again.
func TestTheWorkerAsksMoreOftenOnlyWhileAnUntimedAPIAnswers(t *testing.T) {
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, nil)))
	defer slog.SetDefault(previous)

	capture := startReviewedCapture(t)
	asked := func(during time.Duration) int {
		before := capture.plans.asked()
		time.Sleep(during)
		return capture.plans.asked() - before
	}
	capture.plans.away.Store(true)
	time.Sleep(captureplan.WakeFallback + 2*outageRetry)
	capture.plans.away.Store(false)
	if after := asked(5 * time.Second); after > 3 {
		t.Errorf("after an outage the worker asked %d times in five seconds, want at most three", after)
	}
	capture.plans.untimed.Store(true)
	time.Sleep(captureplan.WakeFallback)
	if untimed := asked(2 * time.Second); untimed < 4 || untimed > 11 {
		t.Errorf("the worker asked an untimed API %d times in two seconds, want about ten", untimed)
	}
	capture.plans.untimed.Store(false)
	time.Sleep(2 * captureUntimedPlanWait)
	if timed := asked(5 * time.Second); timed > 3 {
		t.Errorf("the worker asked %d times in five seconds although the API says the times again, want at most three", timed)
	}
	capture.change(t, 2, captureplan.StopStateRequested, capture.alice, capture.bob)
	capture.waitDone(t)

	var lines []string
	for line := range strings.Lines(logs.String()) {
		if strings.Contains(line, `"event":"recording.capture_plan_questions"`) && strings.Contains(line, capture.attempt.authority.RecordingID.String()) {
			lines = append(lines, line)
		}
	}
	if len(lines) != 2 || !strings.Contains(lines[0], `"untimed":true`) || !strings.Contains(lines[1], `"untimed":false`) {
		t.Errorf("the worker logged %q, want one line for the faster questions and one for the end of them", lines)
	}
}

func TestOnlyAnAnswerWithoutTheHeaderIsUntimed(t *testing.T) {
	now := time.Now().UTC()
	plan := captureTestPlan(t, 1, now)
	response, err := recorderprotocol.NewCapturePlanResponse(captureplan.Change{Plan: plan})
	if err != nil {
		t.Fatal(err)
	}
	input := captureplan.NewWaitInput(plan.Authority(), captureplan.WorkerLease{Owner: "worker", Token: "lease", ExpiresAt: now.Add(time.Minute)}, 0, time.Second)
	for name, test := range map[string]struct {
		status  int
		header  bool
		untimed bool
	}{
		"a plan":                               {status: http.StatusOK, header: true},
		"a plan of an earlier release":         {status: http.StatusOK, untimed: true},
		"no change":                            {status: http.StatusNoContent, header: true},
		"no change of an earlier release":      {status: http.StatusNoContent, untimed: true},
		"a proxy's error while an API is away": {status: http.StatusBadGateway},
	} {
		t.Run(name, func(t *testing.T) {
			server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				if test.header {
					w.Header().Set(recorderprotocol.HeaderTrackEnds, "1")
				}
				w.WriteHeader(test.status)
				if test.status == http.StatusOK {
					_ = json.NewEncoder(w).Encode(response)
				}
			}))
			defer server.Close()
			address, err := url.Parse(server.URL)
			if err != nil {
				t.Fatal(err)
			}
			client, err := NewControlPlaneClientWithURLAndUploader(address, server.Client(), server.Client())
			if err != nil {
				t.Fatal(err)
			}
			change, err := client.WaitForPlan(t.Context(), input)
			var none NoChangeError
			if errors.As(err, &none) != (test.status == http.StatusNoContent) || (err == nil) != (test.status == http.StatusOK) {
				t.Fatalf("status %d gave %v", test.status, err)
			}
			if untimed := change.Untimed || none.Untimed; untimed != test.untimed {
				t.Fatalf("the answer is untimed: %v, want %v", untimed, test.untimed)
			}
		})
	}
}
