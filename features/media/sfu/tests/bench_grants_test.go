package tests

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"sync"
	"time"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// benchGrants renews the source grants of every joined Participant at a rising revision, as
// the API's renewal loop does, because the node's source lease is shorter than a bench run.
type benchGrants struct {
	mu     sync.Mutex
	scopes []protocol.Scope
	err    error
	stop   func()
}

// renewBenchGrants starts the renewals. Call stop before the Episodes end; it reports the
// first failed renewal, so a run cannot pass on a lapsed lease.
func renewBenchGrants(svc *service) *benchGrants {
	grants := &benchGrants{}
	ctx, cancel := context.WithCancel(context.Background())
	var done sync.WaitGroup
	done.Go(func() {
		ticker := time.NewTicker(10 * time.Second)
		defer ticker.Stop()
		for revision := int64(2); ; revision++ {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
			grants.mu.Lock()
			scopes := slices.Clone(grants.scopes)
			grants.mu.Unlock()
			for _, scope := range scopes {
				if err := svc.renewSources(scope, revision); err != nil {
					grants.fail(err)
				}
			}
		}
	})
	grants.stop = sync.OnceFunc(func() { cancel(); done.Wait() })
	return grants
}

func (g *benchGrants) add(scope protocol.Scope) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.scopes = append(g.scopes, scope)
}

func (g *benchGrants) fail(err error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.err == nil {
		g.err = err
	}
}

// finish stops the renewals and returns the first failure.
func (g *benchGrants) finish() error {
	g.stop()
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.err
}

// renewSources grants a Participant's sources again at revision without failing the test, so
// a renewal goroutine can call it.
func (s *service) renewSources(scope protocol.Scope, revision int64) error {
	var controls []protocol.SourceControl
	for _, source := range []string{"microphone", "camera", "screen", "screen_audio"} {
		controls = append(controls, protocol.SourceControl{ParticipantID: scope.ParticipantID, Source: source, Action: protocol.SourceGrant, Revision: revision})
	}
	body, err := json.Marshal(protocol.SourceControlRequest{TenantID: scope.TenantID, EpisodeID: scope.EpisodeID, Controls: controls})
	if err != nil {
		return err
	}
	response, err := s.client.Post(s.baseURL+"/v1/episodes/sources", "application/json", bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("renew %s/%s: %w", scope.EpisodeID, scope.ParticipantID, err)
	}
	defer response.Body.Close()
	if response.StatusCode >= 300 {
		return fmt.Errorf("renew %s/%s: status %d", scope.EpisodeID, scope.ParticipantID, response.StatusCode)
	}
	return nil
}
