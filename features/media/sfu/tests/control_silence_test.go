package tests

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/features/media/sfu/internal/config"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// pass tells the node that a renewal pass was complete, as the API does every 5 seconds.
func (s *service) pass(t *testing.T) {
	t.Helper()
	if status, code := s.call(t, protocol.RouteLeasesPass, protocol.LeasePassRequest{}, nil); status != http.StatusNoContent {
		t.Fatalf("lease pass: status %d code %q", status, code)
	}
}

// During an API outage nobody decides anything, so the node keeps open leases open. A revoke that is
// only lost while the API is healthy must still end by the lease.
func TestControlSilence(t *testing.T) {
	const (
		lease   = 5 * time.Second
		quiet   = 1500 * time.Millisecond
		hold    = 9 * time.Second
		loop    = time.Second // the node looks for a silence once a second
		episode = "episode-silence"
	)
	// call is one class on its own node: alice speaks under a grant and bob hears it.
	type call struct {
		*service
		alice *microphone
		bob   *listener
	}
	start := func(t *testing.T, hold time.Duration) call {
		t.Parallel()
		svc := startService(t, newAuthority(t, "chalk test CA"), func(cfg *config.Config) {
			cfg.SourceLeaseTTL, cfg.ControlSilenceAfter, cfg.ControlSilenceHold = lease, quiet, hold
		})
		c := call{svc, joinAndPublish(t, svc, scopeIn(episode, "alice", 1), "alice-mic"), join(t, svc, scopeIn(episode, "bob", 1))}
		c.control(t, episode, grant("alice", 1))
		c.bob.pull(t, svc, c.alice)
		c.bob.hears(t, "audio under the grant", 20)
		return c
	}
	// stops waits for bob's audio to end and returns when it did, within a fifth of a second.
	stops := func(t *testing.T, c call, within time.Duration) time.Time {
		t.Helper()
		var at time.Time
		eventually(t, "the audio to stop", within, func() bool {
			from := c.bob.audio()
			at = time.Now()
			time.Sleep(200 * time.Millisecond)
			return c.bob.audio() == from
		})
		return at
	}
	logged := func(c call, state string) bool {
		for _, line := range strings.Split(c.logs.String(), "\n") {
			if strings.Contains(line, "event=sfu.control.silence") && strings.Contains(line, "state="+state) {
				return true
			}
		}
		return false
	}

	t.Run("media outlives the lease while the API is silent, and a grant withdrawn meanwhile ends after it", func(t *testing.T) {
		c := start(t, time.Minute)
		c.control(t, episode, grant("alice", 1))
		c.pass(t)
		time.Sleep(2 * lease)
		c.bob.hears(t, "audio past the lease", 20)
		if !logged(c, "started") {
			t.Fatalf("the silence was not logged: %s", c.logs)
		}
		// The API is back. Its pass does not renew alice, who was removed while the node heard nothing.
		c.pass(t)
		if !logged(c, "ended") {
			t.Fatalf("the end of the silence was not logged: %s", c.logs)
		}
		back := time.Now()
		for range 4 {
			time.Sleep(quiet / 4)
			c.pass(t)
		}
		if waited := stops(t, c, lease+time.Second).Sub(back); waited > lease+time.Second {
			t.Fatalf("a withdrawn grant ran %s after the API came back", waited)
		}
	})

	t.Run("an API that answers without its database sends no pass, so media goes on and people still connect", func(t *testing.T) {
		c := start(t, time.Minute)
		c.control(t, episode, grant("alice", 1))
		c.pass(t)
		time.Sleep(lease + loop)
		late := join(t, c.service, scopeIn(episode, "carol", 1)) // control calls that need no renewal keep coming
		late.pull(t, c.service, c.alice)
		late.hears(t, "audio for somebody who connected during the outage", 20)
		c.bob.hears(t, "audio past the lease", 20)
	})

	t.Run("a lost revoke still ends by the lease while passes arrive, and a later silence does not revive it", func(t *testing.T) {
		c := start(t, time.Minute)
		c.control(t, episode, grant("alice", 1))
		withdrawn := time.Now()
		for time.Since(withdrawn) < quiet+quiet/5 { // long enough for a pass to have left alice out
			c.pass(t)
			time.Sleep(quiet / 8)
		}
		c.bob.hears(t, "audio before the lease ends", 5)
		if ran := stops(t, c, lease).Sub(withdrawn); ran > lease+loop {
			t.Fatalf("a lost revoke ran %s, beyond the %s lease", ran, lease)
		}
		time.Sleep(quiet + loop)
		c.bob.silent(t, "in the silence after the lease ended")
	})

	t.Run("a revoke during the silence stops at once and stays stopped", func(t *testing.T) {
		c := start(t, time.Minute)
		c.control(t, episode, grant("alice", 1))
		c.pass(t)
		time.Sleep(lease + loop)
		c.bob.hears(t, "audio past the lease", 20)
		if result := c.control(t, episode, revoke("alice", 2)).Results[0]; !result.Applied {
			t.Fatalf("revoke: %+v", result)
		}
		c.bob.silent(t, "after the revoke")
		time.Sleep(2 * loop)
		c.bob.silent(t, "while the silence goes on")
	})

	t.Run("the hold runs out", func(t *testing.T) {
		c := start(t, hold)
		c.control(t, episode, grant("alice", 1))
		c.pass(t)
		silent := time.Now()
		ran := stops(t, c, hold+loop).Sub(silent)
		if ran < lease+loop || ran > hold+loop/2 {
			t.Fatalf("media ran %s after the last pass, want about the %s hold", ran, hold)
		}
		eventually(t, "the end of the hold in the log", 2*loop, func() bool { return logged(c, "hold_expired") })
	})

	t.Run("a pass that failed for this node counts as silence", func(t *testing.T) {
		c := start(t, time.Minute)
		joinAndPublish(t, c.service, scopeIn(episode, "carol", 1), "carol-mic")
		c.control(t, episode, grant("alice", 1), grant("carol", 2))
		c.pass(t)
		// The API reaches the node for carol, fails before alice, and so reports no pass.
		for began := time.Now(); time.Since(began) < lease+loop; time.Sleep(quiet / 4) {
			c.control(t, episode, grant("carol", 2))
		}
		c.bob.hears(t, "audio of the source the failed pass left out", 20)
	})

	for name, setup := range map[string]struct {
		hold  time.Duration
		armed bool
	}{"an API that never sent a pass": {time.Minute, false}, "a hold of 0": {0, true}} {
		t.Run(name+" leaves the lease as the bound", func(t *testing.T) {
			c := start(t, setup.hold)
			c.control(t, episode, grant("alice", 1))
			if setup.armed {
				c.pass(t)
			}
			renewed := time.Now()
			if ran := stops(t, c, lease+loop).Sub(renewed); ran > lease+loop/2 {
				t.Fatalf("media ran %s without a renewal, beyond the %s lease", ran, lease)
			}
		})
	}
}
