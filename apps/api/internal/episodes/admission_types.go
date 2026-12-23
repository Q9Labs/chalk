package episodes

import (
	"encoding/json"

	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type AdmitParticipantInput struct {
	Admission          AdmissionMode
	TenantID           utilities.ID
	SpaceID            utilities.ID
	EpisodeID          utilities.ID
	ParticipantID      utilities.ID
	Name               string
	Description        string
	Metadata           json.RawMessage
	Role               string
	IdentityID         utilities.ID
	IdentityExternalID string
	IdentityKind       IdentityKind
	// Backend reports that a Tenant API key or service, not a person's session, made the request.
	Backend bool
	Request Request
	// StartOver is the seat generation whose answers end, and the seat gets a new one. A seat nobody has entered otherwise keeps its
	// generation, so an earlier answer stays usable. That includes a seat another request has already started over.
	StartOver int64
}

type Admission struct {
	Episode          Episode
	Participant      Participant
	Intent           Intent
	JoinIntent       Intent
	AdmissionRequest *AdmissionRequest
	// Earlier is the answer an earlier request got, when this one kept the seat for it.
	Earlier *EarlierAnswer
}

// EarlierAnswer is an answer to the same admission request whose page has not entered yet.
type EarlierAnswer struct {
	// ConnectionID is the media connection it names, or "" while that request is still opening one.
	ConnectionID string
}
