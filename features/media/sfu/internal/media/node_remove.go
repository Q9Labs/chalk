package media

import "github.com/q9labs/chalk/features/media/sfu/protocol"

// RemoveParticipant ends the Participant's place in the Episode up to the scope's generation, so a
// removed person stops receiving as well as sending. Under one lock it raises the Participant's
// fence past the generation and picks the live session, so a create that lands before the call is
// closed by it and a delayed one that lands after is refused. A session at a newer generation is a
// later entry and stays. Repeating the call changes nothing.
func (n *Node) RemoveParticipant(scope protocol.Scope, trace Trace) error {
	if err := ValidateScope(scope); err != nil {
		return err
	}
	key := keyOf(scope)
	n.mu.Lock()
	evict, unfenced := n.fenceVictim(key)
	if unfenced == nil {
		if evict != nil {
			n.fences.Delete(*evict)
		}
		n.raiseFence(key, scope.Generation+1)
	}
	session := n.participants[key]
	n.mu.Unlock()
	if session != nil && session.scope.Generation <= scope.Generation {
		session.Note(trace)
		session.CloseFor(CloseRemoved)
	}
	return unfenced
}
