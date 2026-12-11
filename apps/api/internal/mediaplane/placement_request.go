package mediaplane

// DefaultExpectedParticipants sizes a class with no booking. With one camera per Participant four
// reserve 7,000 packets/s on a production node, room for a typical small call to grow.
const DefaultExpectedParticipants = 4

// SizeTier is a Space's optional expected class size. It sizes a class that has no booked
// headcount, so placement can reserve room for it on the node that fits it best instead of
// guessing.
type SizeTier string

const (
	SizeTierSmall  SizeTier = "small"
	SizeTierMedium SizeTier = "medium"
	SizeTierLarge  SizeTier = "large"
)

// SizeTierValues lists the stored tier names, smallest first.
func SizeTierValues() []string {
	return []string{string(SizeTierSmall), string(SizeTierMedium), string(SizeTierLarge)}
}

// ParseSizeTier reads a stored or requested tier name.
func ParseSizeTier(value string) (SizeTier, bool) {
	switch tier := SizeTier(value); tier {
	case SizeTierSmall, SizeTierMedium, SizeTierLarge:
		return tier, true
	}
	return "", false
}

// Participants is the class size a tier places for: up to 6, 7 to 15, or a full class. A full
// class is 16 because the Chalk SFU admits at most 16 Participants per Episode
// (SFU_MAX_EPISODE_PARTICIPANTS), so reserving more would hold room no one can use.
func (tier SizeTier) Participants() int {
	switch tier {
	case SizeTierSmall:
		return 6
	case SizeTierMedium:
		return 15
	case SizeTierLarge:
		return 16
	}
	return 0
}

// ExpectedParticipants is the size a new class is placed for: its booked headcount, else its
// Space's size tier, else zero, which leaves it unbooked (see PlacementRequest).
func ExpectedParticipants(booked int, tier *SizeTier) int {
	if booked > 0 {
		return booked
	}
	if tier != nil {
		return tier.Participants()
	}
	return 0
}

// PlacementRequest is a new Episode asking for a node. Expected is the size it was declared at,
// by a booked headcount or its Space's size tier (ExpectedParticipants), zero when neither names
// one; placement picks an unbooked class's node at DefaultExpectedParticipants but holds only its
// first join.
type PlacementRequest struct {
	TenantID  string
	EpisodeID string
	Expected  int
}

// ExpectedSize is the class size a placement is charged at: the declared size, or
// DefaultExpectedParticipants when unbooked.
func (request PlacementRequest) ExpectedSize() int {
	if request.Expected > 0 {
		return request.Expected
	}
	return DefaultExpectedParticipants
}
