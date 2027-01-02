package providerbridge

import (
	"context"
	"errors"
	"slices"
	"sync"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type pagedGrants struct {
	pages [][]SourceGrant
	err   error // what the read after the last page returns
}

func (g *pagedGrants) ListRenewableSourceGrants(context.Context, SourceGrant, int) ([]SourceGrant, error) {
	if len(g.pages) == 0 {
		return nil, g.err
	}
	page := g.pages[0]
	g.pages = g.pages[1:]
	return page, nil
}

type renewingNode struct {
	ChalkNode
	err error
}

func (n renewingNode) ControlSources(context.Context, mediaplane.ControlSourcesInput) ([]mediaplane.SourceControlResult, error) {
	return nil, n.err
}

type passNode struct {
	id     string
	err    error
	mu     *sync.Mutex
	passed *[]string
}

func (n passNode) NodeID() string { return n.id }

func (n passNode) LeasePass(context.Context) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	*n.passed = append(*n.passed, n.id)
	return n.err
}

// A node takes the absence of passes for an outage and keeps its leases, so it must hear a pass
// exactly when every standing grant it holds was renewed.
func TestOnlyACompletePassIsAnnounced(t *testing.T) {
	grantOn := func(node string, episode byte) SourceGrant {
		return SourceGrant{Node: node, Generation: 1, EpisodeID: utilities.IDFromBytes([16]byte{episode}), Source: mediaplane.SourceMicrophone, Revision: 1}
	}
	unreachable := errors.New("unreachable")
	for name, tc := range map[string]struct {
		grants  pagedGrants
		renewal map[string]error
		want    []string
	}{
		"every node, also one without grants": {
			grants: pagedGrants{pages: [][]SourceGrant{{grantOn("a", 1)}, {grantOn("old", 2)}}},
			want:   []string{"a", "idle", "old"},
		},
		"not a node that failed for one Episode": {
			grants:  pagedGrants{pages: [][]SourceGrant{{grantOn("a", 1)}, {grantOn("old", 2)}}},
			renewal: map[string]error{"a": unreachable},
			want:    []string{"idle", "old"},
		},
		"nobody when the database fails half way": {
			grants: pagedGrants{pages: [][]SourceGrant{{grantOn("a", 1)}}, err: unreachable},
		},
	} {
		t.Run(name, func(t *testing.T) {
			var mu sync.Mutex
			var passed []string
			fleet := []passNode{{"a", nil, &mu, &passed}, {"old", mediaplane.ErrUnsupportedOperation, &mu, &passed}, {"idle", nil, &mu, &passed}}
			leases := NewSourceLeases(&tc.grants, func(node string, _ int64) (ChalkNode, error) {
				return renewingNode{err: tc.renewal[node]}, nil
			}, LeasePassNodesOf(func() []passNode { return fleet }))
			leases.pageSize = 1
			if err := leases.Renew(t.Context()); !errors.Is(err, tc.grants.err) {
				t.Fatalf("Renew() = %v, want %v", err, tc.grants.err)
			}
			slices.Sort(passed)
			if !slices.Equal(passed, tc.want) {
				t.Errorf("passes went to %v, want %v", passed, tc.want)
			}
		})
	}
}
