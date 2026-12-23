package protocol

type CreateSessionResponse struct {
	ConnectionID    string `json:"connectionId"`
	NodeIncarnation string `json:"nodeIncarnation"`
	// HandsOutUnused says this node follows HeaderReuseUnused. An older node leaves it out, and its create closed the
	// Participant's earlier session.
	HandsOutUnused bool `json:"handsOutUnused,omitempty"`
}
