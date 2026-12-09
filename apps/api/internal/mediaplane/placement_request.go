package mediaplane

// DefaultExpectedParticipants sizes a class with no booking: four Participants reserve as much as
// six (the SFU's class ceiling), so two to six people all fit what it charges.
const DefaultExpectedParticipants = 4

// PlacementRequest is a new Episode asking for a node. Expected is its booked headcount, zero
// when unbooked; placement sizes an unbooked class at DefaultExpectedParticipants.
type PlacementRequest struct {
	TenantID  string
	EpisodeID string
	Expected  int
}

// ExpectedSize is the class size a placement is charged at: the booked headcount, or
// DefaultExpectedParticipants when unbooked.
func (request PlacementRequest) ExpectedSize() int {
	if request.Expected > 0 {
		return request.Expected
	}
	return DefaultExpectedParticipants
}
