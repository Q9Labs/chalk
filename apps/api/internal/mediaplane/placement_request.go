package mediaplane

import "context"

// DefaultExpectedParticipants sizes a class with no booking. With one camera per Participant four
// reserve 7,000 packets/s on a production node, room for a typical small call to grow.
const DefaultExpectedParticipants = 4

// MinimumBookedParticipants is the least a booked class is sized for. A booking lists who is taught
// and who teaches, not the staff member who sits in: 444 of the 501 classes booked for two between 9
// and 23 December 2026 had three or more people, and the third was refused on a node packed for two.
const MinimumBookedParticipants = 3

// PlacementRequest is a new Episode asking for a node. Expected is its booked headcount, zero
// when unbooked; placement picks an unbooked class's node at DefaultExpectedParticipants but
// holds only its first join. Country is the ISO 3166 code of the person whose request starts the
// Episode, empty when unknown; placement prefers the nodes in the region nearest it. Node is the one
// node an operator asked for: the Episode starts there or not at all.
type PlacementRequest struct {
	TenantID  string
	EpisodeID string
	Expected  int
	Country   string
	Node      string
}

// ExpectedSize is the class size a placement is charged at: the booked headcount, at least
// MinimumBookedParticipants, or DefaultExpectedParticipants when unbooked.
func (request PlacementRequest) ExpectedSize() int {
	if request.Expected > 0 {
		return max(request.Expected, MinimumBookedParticipants)
	}
	return DefaultExpectedParticipants
}

type callerCountryKey struct{}

// WithCallerCountry records the country of the person behind a request, so an Episode the request
// starts is placed near them. Only a request from that person's own device should carry it: a
// Tenant's server calls from wherever it is hosted.
func WithCallerCountry(ctx context.Context, country string) context.Context {
	return context.WithValue(ctx, callerCountryKey{}, country)
}

// CallerCountry is the country WithCallerCountry recorded, or empty.
func CallerCountry(ctx context.Context) string {
	country, _ := ctx.Value(callerCountryKey{}).(string)
	return country
}
