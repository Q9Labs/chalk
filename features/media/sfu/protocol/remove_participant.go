package protocol

// RemoveParticipantRequest closes the Participant's session, at the scope's generation or an older
// one, and refuses a later create at those generations. An absent session is already removed.
type RemoveParticipantRequest struct {
	Scope Scope `json:"scope"`
}
