package media

import (
	"errors"
	"sync"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// ErrHandedElsewhere refuses a page whose session was handed out more than once and used by
// another page first. It reads as gone, so that page asks for a session of its own.
var ErrHandedElsewhere = errors.New("session used by another hand-out")

// handOut is who a session was given to. The API can give a session nobody has used to a second
// request for the same seat, because it cannot know which of the two answers a browser will use.
type handOut struct {
	// mu is its own lock because a create holds Node.mu here, under which nothing may take Session.mu.
	mu sync.Mutex
	// used is set by the first request a browser makes on the session, and holder names the
	// hand-out that made it.
	used   bool
	holder string
	// again is set once a second request was given the session.
	again bool
}

// Claim lets a browser's request through when its hand-out may use the session. The first
// hand-out to make one keeps a session that was given out twice.
func (s *Session) Claim(holder string) error {
	s.handed.mu.Lock()
	defer s.handed.mu.Unlock()
	if !s.handed.used {
		s.handed.used, s.handed.holder = true, holder
		return nil
	}
	if s.handed.again && s.handed.holder != holder {
		return ErrHandedElsewhere
	}
	return nil
}

// handAgain gives an unused session to a second request and restarts its connect timer. It
// reports false when a browser already uses the session, or it closed or is about to. Only a
// Participant's session is handed out again, never a capture's.
func (s *Session) handAgain(scope protocol.Scope, allocation *int64) bool {
	if s == nil || !s.kind.participant {
		return false
	}
	s.handed.mu.Lock()
	defer s.handed.mu.Unlock()
	if s.handed.used || s.scope != scope || allocation != nil && s.allocation != *allocation {
		return false
	}
	// A timer that fired is closing the session, and one that was stopped has closed it.
	if !s.connectTimer.Stop() {
		return false
	}
	s.connectTimer.Reset(s.node.cfg.ConnectTimeout)
	if s.cause.Load() != nil {
		return false
	}
	s.handed.again = true
	return true
}
