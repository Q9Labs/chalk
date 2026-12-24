package recordercapture

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/capturesignaling"
)

// queueTestSignaling keeps the commands of a connection as the API does. It runs
// them in order, lets none past one that is unfinished, repeats the result of one
// that is finished, and takes nothing but the answer while an offer is open. Every
// pull comes with an offer.
type queueTestSignaling struct {
	pullTestSignaling
	commands []*queueTestCommand
	offer    captureplane.ProviderReference
	hangs    []captureplane.OperationKind // the next command of these is not finished
	loses    captureplane.OperationKind   // the next one is finished, and its reply is lost
	refuses  captureplane.OperationKind   // the next one is refused for good
}

type queueTestCommand struct {
	key     capturesignaling.CommandKey
	answer  string
	result  *capturesignaling.Execution
	refused bool
}

var errQueueTestRefused = errors.New("the SFU refused the command")

func (s *queueTestSignaling) Execute(ctx context.Context, request capturesignaling.ExecuteRequest) (capturesignaling.Execution, error) {
	command := request.Command
	operation := command.Identity.Operation
	key := capturesignaling.CommandKey{SignalingHandle: command.SignalingHandle, Operation: operation, PlanRevision: command.Identity.PlanRevision, IdempotencyKey: command.Identity.IdempotencyKey}
	var answer string
	if input := command.Input.RenegotiateCaptureConnection; input != nil {
		answer = input.Description.SDP
	}
	index := slices.IndexFunc(s.commands, func(known *queueTestCommand) bool { return known.key == key })
	if index < 0 {
		index = len(s.commands)
		s.commands = append(s.commands, &queueTestCommand{key: key, answer: answer})
	}
	known := s.commands[index]
	switch {
	case known.answer != answer:
		return capturesignaling.Execution{}, capturesignaling.ErrConflict
	case known.result != nil:
		return *known.result, nil
	case known.refused:
		return capturesignaling.Execution{}, errQueueTestRefused
	case slices.ContainsFunc(s.commands[:index], func(earlier *queueTestCommand) bool { return earlier.result == nil && !earlier.refused }):
		return capturesignaling.Execution{}, fmt.Errorf("%s waits behind an unfinished command: %w", operation, capturesignaling.ErrTimeout)
	case s.offer != "" && operation != captureplane.OperationRenegotiateCaptureConnection:
		return capturesignaling.Execution{}, capturesignaling.ErrNegotiationMismatch
	case operation == s.refuses:
		s.refuses, known.refused = "", true
		return capturesignaling.Execution{}, errQueueTestRefused
	}
	if hang := slices.Index(s.hangs, operation); hang >= 0 {
		s.hangs = slices.Delete(s.hangs, hang, hang+1)
		<-ctx.Done()
		return capturesignaling.Execution{}, ctx.Err()
	}
	execution, err := s.run(ctx, request, key)
	if err != nil {
		return capturesignaling.Execution{}, err
	}
	known.result = &execution
	if operation == s.loses {
		s.loses = ""
		<-ctx.Done()
		return capturesignaling.Execution{}, ctx.Err()
	}
	return execution, nil
}

func (s *queueTestSignaling) run(ctx context.Context, request capturesignaling.ExecuteRequest, key capturesignaling.CommandKey) (capturesignaling.Execution, error) {
	if input := request.Command.Input.RenegotiateCaptureConnection; input != nil {
		s.calls = append(s.calls, "answer")
		s.offer = ""
		return capturesignaling.Execution{Key: key, Result: capturesignaling.CommandResult{RenegotiateCaptureConnection: &captureplane.RenegotiateCaptureConnectionResult{
			Connection: input.Metadata.Connection("connection"), Negotiation: captureplane.Negotiation{Requirement: captureplane.NegotiationNotRequired},
		}}}, nil
	}
	if input := request.Command.Input.CloseCaptureConnection; input != nil {
		s.calls = append(s.calls, "close connection")
		return capturesignaling.Execution{Key: key, Result: capturesignaling.CommandResult{CloseCaptureConnection: &captureplane.CloseCaptureConnectionResult{
			Connection: input.Metadata.Connection("connection"), Closed: true,
		}}}, nil
	}
	execution, err := s.pullTestSignaling.Execute(ctx, request)
	if pulled := execution.Result.PullCaptureTracks; err == nil && pulled != nil {
		s.offer = captureplane.ProviderReference(fmt.Sprintf("offer-%d", s.mids))
		pulled.Negotiation = captureplane.Negotiation{ID: s.offer, Requirement: captureplane.NegotiationAnswerNeeded, Description: &captureplane.Description{Type: "offer", SDP: "v=0 " + s.offer.String()}}
	}
	return execution, err
}

// queueTestPeer never gives the same answer twice, as Pion does not.
type queueTestPeer struct {
	pullTestPeer
	answers int
}

func (p *queueTestPeer) AnswerRemoteOffer(context.Context, captureplane.Negotiation) (captureplane.Description, error) {
	p.answers++
	return captureplane.Description{Type: "answer", SDP: fmt.Sprintf("v=0 answer %d", p.answers)}, nil
}

type queueTest struct {
	*Coordinator
	t         *testing.T
	signaling *queueTestSignaling
	peer      *queueTestPeer
	bob       captureplane.PulledCaptureTrack
}

func startQueueTest(t *testing.T) queueTest {
	t.Helper()
	now := time.Now().UTC()
	authority, signaling, peer := tapTestAuthority(t, now), &queueTestSignaling{}, &queueTestPeer{}
	coordinator, err := NewCoordinator(authority, signaling, peer, Config{})
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := coordinator.Bootstrap(t.Context(), tapTestPlan(t, authority, 1, now, "alice-mic", "bob-mic"))
	if err != nil {
		t.Fatal(err)
	}
	signaling.calls = nil
	return queueTest{Coordinator: coordinator, t: t, signaling: signaling, peer: peer, bob: pullTestTrack(t, snapshot, "bob-mic")}
}

// pullBobAgain gives up after a moment, as the worker does after its limit.
func (q queueTest) pullBobAgain() (Snapshot, error) {
	ctx, cancel := context.WithTimeout(q.t.Context(), 30*time.Millisecond)
	defer cancel()
	return q.PullAgain(ctx, []captureplane.PulledCaptureTrack{q.bob})
}

func (q queueTest) plan(tracks ...string) captureplan.Plan {
	q.t.Helper()
	return tapTestPlan(q.t, q.authority, 2, time.Now().UTC(), tracks...)
}

// Bob's silent track is pulled again and the caller gives up, at each point where
// that can happen. The API lets no other command past the one that was given up, so
// what comes next must get it through first: a joiner, the next try, and the stop.
func TestWhatComesAfterAnUnfinishedPullAgainGetsThrough(t *testing.T) {
	const (
		closes  = captureplane.OperationCloseCaptureTracks
		pulls   = captureplane.OperationPullCaptureTracks
		answers = captureplane.OperationRenegotiateCaptureConnection
	)
	for name, giveUp := range map[string]func(*queueTestSignaling){
		"close hangs":         func(s *queueTestSignaling) { s.hangs = []captureplane.OperationKind{closes} },
		"close's reply lost":  func(s *queueTestSignaling) { s.loses = closes },
		"pull hangs":          func(s *queueTestSignaling) { s.hangs = []captureplane.OperationKind{pulls} },
		"pull's reply lost":   func(s *queueTestSignaling) { s.loses = pulls },
		"answer hangs":        func(s *queueTestSignaling) { s.hangs = []captureplane.OperationKind{answers} },
		"answer's reply lost": func(s *queueTestSignaling) { s.loses = answers },
	} {
		start := func(t *testing.T) queueTest {
			test := startQueueTest(t)
			giveUp(test.signaling)
			if _, err := test.pullBobAgain(); !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("PullAgain ended with %v, want the deadline", err)
			}
			return test
		}
		t.Run(name+", then a joiner", func(t *testing.T) {
			test := start(t)
			after, err := test.Reconcile(t.Context(), test.plan("alice-mic", "bob-mic", "carol-mic"))
			if err != nil {
				t.Fatal(err)
			}
			pullTestTrack(t, after, "carol-mic")
			if pullTestTrack(t, after, "bob-mic").MID == test.bob.MID {
				t.Fatal("bob's track was not pulled anew")
			}
			if want := []string{"close bob-mic", "pull bob-mic", "answer", "pull carol-mic", "answer"}; !slices.Equal(test.signaling.calls, want) {
				t.Fatalf("the SFU did %q, want %q", test.signaling.calls, want)
			}
		})
		t.Run(name+", then the next try", func(t *testing.T) {
			test := start(t)
			after, err := test.pullBobAgain()
			if err != nil {
				t.Fatal(err)
			}
			if pullTestTrack(t, after, "bob-mic").MID == test.bob.MID {
				t.Fatal("bob's track was not pulled anew")
			}
			if want := []string{"close bob-mic", "pull bob-mic", "answer"}; !slices.Equal(test.signaling.calls, want) {
				t.Fatalf("the SFU did %q, want %q", test.signaling.calls, want)
			}
		})
		t.Run(name+", then everybody leaves and the recording stops", func(t *testing.T) {
			test := start(t)
			if _, err := test.Reconcile(t.Context(), test.plan()); err != nil {
				t.Fatal(err)
			}
			if err := test.Close(t.Context(), true); err != nil {
				t.Fatal(err)
			}
		})
	}
}

// The end of a connection may pass an unfinished pull or answer at the API, but not
// an unfinished close of a track.
func TestTheEndOfAConnectionPassesAnUnfinishedClose(t *testing.T) {
	test := startQueueTest(t)
	test.signaling.hangs = []captureplane.OperationKind{captureplane.OperationCloseCaptureTracks}
	if _, err := test.pullBobAgain(); err == nil {
		t.Fatal("PullAgain got through")
	}
	if err := test.Close(t.Context(), true); err != nil {
		t.Fatal(err)
	}
	if want := []string{"close bob-mic", "close connection"}; !slices.Equal(test.signaling.calls, want) {
		t.Fatalf("the SFU did %q, want %q", test.signaling.calls, want)
	}
}

// A refusal is final, and the same command would be refused forever. The next plan
// goes on without it, and the next try starts afresh.
func TestARefusedPullAgainIsNotRepeatedForever(t *testing.T) {
	test := startQueueTest(t)
	test.signaling.refuses = captureplane.OperationPullCaptureTracks
	if _, err := test.pullBobAgain(); !errors.Is(err, errQueueTestRefused) {
		t.Fatalf("PullAgain ended with %v, want the refusal", err)
	}
	joined, err := test.Reconcile(t.Context(), test.plan("alice-mic", "bob-mic", "carol-mic"))
	if err != nil {
		t.Fatal(err)
	}
	pullTestTrack(t, joined, "carol-mic")
	after, err := test.pullBobAgain()
	if err != nil {
		t.Fatal(err)
	}
	if pullTestTrack(t, after, "bob-mic").MID == test.bob.MID {
		t.Fatal("bob's track was not pulled anew")
	}
}

// Bob muted and unmuted since his track was due, so he has a new one. It is not
// closed for the silence of the old one.
func TestPullAgainLeavesATrackAloneThatIsPulledAnewAlready(t *testing.T) {
	test := startQueueTest(t)
	if _, err := test.Reconcile(t.Context(), test.plan("alice-mic")); err != nil {
		t.Fatal(err)
	}
	if _, err := test.Reconcile(t.Context(), tapTestPlan(t, test.authority, 3, time.Now().UTC(), "alice-mic", "bob-mic")); err != nil {
		t.Fatal(err)
	}
	test.signaling.calls = nil
	if _, err := test.pullBobAgain(); err != nil || len(test.signaling.calls) != 0 {
		t.Fatalf("the SFU did %q and PullAgain ended with %v, want nothing done", test.signaling.calls, err)
	}
}
