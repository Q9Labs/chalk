package control

import (
	"net/http"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

func (s *Server) leasePass(w http.ResponseWriter, r *http.Request) error {
	var request protocol.LeasePassRequest
	if err := s.decode(w, r, &request); err != nil {
		return err
	}
	s.node.LeasePass()
	w.WriteHeader(http.StatusNoContent)
	return nil
}
