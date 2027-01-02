package control

import (
	"net/http"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// removeParticipant closes whatever session the Participant has. Nothing left to close is a success.
func (s *Server) removeParticipant(w http.ResponseWriter, r *http.Request) error {
	var request protocol.RemoveParticipantRequest
	if err := s.decode(w, r, &request); err != nil {
		return err
	}
	noteScope(r, request.Scope)
	if err := s.node.RemoveParticipant(request.Scope, traceOf(r)); err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}
