package providerbridge

import (
	"context"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/mediapublications"
	"github.com/q9labs/chalk/apps/api/internal/provideroperations"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type boundEpisode struct{ EpisodeProviders }

func (boundEpisode) BindingOf(context.Context, utilities.ID, utilities.ID) (string, string, int64, error) {
	return mediaplane.ProviderChalkSFU.SettingName(), "sfu-a", 1, nil
}

// removalNode answers each call with the next error of its script, then with success.
type removalNode struct {
	ChalkNode
	revokes, closes []error
	calls           []string
	closed          mediaplane.Scope
}

func next(script *[]error) error {
	if len(*script) == 0 {
		return nil
	}
	err := (*script)[0]
	*script = (*script)[1:]
	return err
}

func (n *removalNode) ControlSources(_ context.Context, input mediaplane.ControlSourcesInput) ([]mediaplane.SourceControlResult, error) {
	n.calls = append(n.calls, "revoke")
	if err := next(&n.revokes); err != nil {
		return nil, err
	}
	results := make([]mediaplane.SourceControlResult, len(input.Controls))
	for index, control := range input.Controls {
		results[index] = mediaplane.SourceControlResult{SourceControl: control, Applied: true}
	}
	return results, nil
}

func (n *removalNode) CloseParticipant(_ context.Context, scope mediaplane.Scope) error {
	n.calls = append(n.calls, "close")
	n.closed = scope
	return next(&n.closes)
}

// A removal is confirmed only once the node revoked the sources and closed the session. A node too
// old to close a session confirms on the revoke, as every node did before.
func TestRemovalIsConfirmedAfterTheSessionClosed(t *testing.T) {
	failed := []error{mediaplane.ErrProviderFailed}
	confirmed, ambiguous := provideroperations.OutcomeConfirmed, provideroperations.OutcomeAmbiguous
	for name, tc := range map[string]struct {
		node  removalNode
		want  []provideroperations.Outcome
		calls int
	}{
		"both succeed":     {removalNode{}, []provideroperations.Outcome{confirmed}, 2},
		"the revoke fails": {removalNode{revokes: failed}, []provideroperations.Outcome{ambiguous, confirmed}, 3},
		"the close fails":  {removalNode{closes: failed}, []provideroperations.Outcome{ambiguous, confirmed}, 4},
		"an old node":      {removalNode{closes: []error{mediaplane.ErrUnsupportedOperation}}, []provideroperations.Outcome{confirmed}, 2},
	} {
		t.Run(name, func(t *testing.T) {
			node := &tc.node
			executor := NewSFUExecutor(mediapublications.NewService(nil), nil).
				WithChalkSFU(boundEpisode{}, func(string, int64) (ChalkNode, error) { return node, nil })
			input := provideroperations.OperationInput{
				OperationID: "op-kick", Effect: provideroperations.EffectRemoveParticipant,
				TenantID: utilities.IDFromBytes([16]byte{1}), EpisodeID: utilities.IDFromBytes([16]byte{2}), ParticipantID: utilities.IDFromBytes([16]byte{3}), ParticipantGeneration: 2, ControlRevision: 7,
			}
			for attempt, want := range tc.want {
				if got := executor.Dispatch(t.Context(), input); got.Outcome != want {
					t.Fatalf("attempt %d: %+v, want %s", attempt+1, got, want)
				}
			}
			if len(node.calls) != tc.calls || node.calls[len(node.calls)-1] != "close" {
				t.Errorf("calls %v, want %d ending in a close", node.calls, tc.calls)
			}
			if want := (mediaplane.Scope{TenantID: input.TenantID.String(), EpisodeID: input.EpisodeID.String(), ParticipantID: input.ParticipantID.String(), Generation: 2}); node.closed != want {
				t.Errorf("closed %+v, want %+v", node.closed, want)
			}
		})
	}
}
