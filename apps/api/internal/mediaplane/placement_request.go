package mediaplane

// DefaultExpectedParticipants sizes a class with no booking. With one camera per Participant four
// reserve 7,000 packets/s on a production node, room for a typical small call to grow.
const DefaultExpectedParticipants = 4

// PlacementRequest is a new Episode asking for a node. Expected is its booked headcount, zero
// when unbooked; placement picks an unbooked class's node at DefaultExpectedParticipants but
// holds only its first join.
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
