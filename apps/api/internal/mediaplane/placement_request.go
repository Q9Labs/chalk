package mediaplane

// DefaultExpectedParticipants sizes a class with no booking: four Participants reserve as much as
// six (the SFU's class ceiling), so two to six people all fit what it charges.
const DefaultExpectedParticipants = 4

// PlacementRequest is a new Episode asking for a node. Expected is its booked headcount, zero
// when unbooked; placement sizes it at no less than DefaultExpectedParticipants.
type PlacementRequest struct {
	TenantID  string
	EpisodeID string
	Expected  int
}

// ExpectedSize is the class size a placement is charged at.
func (request PlacementRequest) ExpectedSize() int {
	return max(request.Expected, DefaultExpectedParticipants)
}
