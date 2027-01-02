package recordingpresentation

import "github.com/q9labs/chalk/apps/api/internal/peoplelimits"

// MaximumParticipants is everyone a call can seat, because a presentation lists people who never sent media.
const MaximumParticipants = peoplelimits.Seats
