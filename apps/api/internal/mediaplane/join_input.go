package mediaplane

type CreateJoinInput struct {
	Provider              Provider
	Scope                 Scope
	Episode               Episode
	ParticipantName       string
	ExternalParticipantID string
	ParticipantPreset     string
	Metadata              map[string]string
	// AllowRelay lets the media plane hand out relay (TURN) credentials. Only
	// callers attributable to an authenticated owner set it.
	AllowRelay bool
	// ReuseUnused returns the participant's connection at the same generation when no browser has used it yet,
	// so an earlier answer for the same seat stays usable. A caller that names the connection it holds wants
	// another one, and leaves it false.
	ReuseUnused bool
}
