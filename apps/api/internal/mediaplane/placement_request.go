package mediaplane

import "context"

// DefaultExpectedParticipants sizes a class with no booking. With one camera per Participant four
// reserve 7,000 packets/s on a production node, room for a typical small call to grow.
const DefaultExpectedParticipants = 4

// PlacementRequest is a new Episode asking for a node. Expected is its booked headcount, zero
// when unbooked; placement picks an unbooked class's node at DefaultExpectedParticipants but
// holds only its first join. Country is the ISO 3166 code of the person whose request starts the
// Episode, empty when unknown; placement prefers the nodes in the region nearest it.
type PlacementRequest struct {
	TenantID  string
	EpisodeID string
	Expected  int
	Country   string
}

// ExpectedSize is the class size a placement is charged at: the booked headcount, or
// DefaultExpectedParticipants when unbooked.
func (request PlacementRequest) ExpectedSize() int {
	if request.Expected > 0 {
		return request.Expected
	}
	return DefaultExpectedParticipants
}

type callerKey struct{}

type caller struct{ country string }

// WithCallerCountry records that a request comes from a person's own device, and the country it
// comes from (empty when the edge does not know it), so a call the request starts or first joins is
// placed near them. Only a request from that person's own device should carry it: a Tenant's server
// calls from wherever it is hosted.
func WithCallerCountry(ctx context.Context, country string) context.Context {
	return context.WithValue(ctx, callerKey{}, caller{country: country})
}

// CallerCountry is the country WithCallerCountry recorded, or empty.
func CallerCountry(ctx context.Context) string {
	value, _ := ctx.Value(callerKey{}).(caller)
	return value.country
}

// CallerOnDevice reports whether the request comes from a person's own device (WithCallerCountry),
// as opposed to a Tenant's server.
func CallerOnDevice(ctx context.Context) bool {
	_, ok := ctx.Value(callerKey{}).(caller)
	return ok
}

// The placed_at values of the chalk_sfu.placed log, which tell a placement near the person who
// started the call from a provisional one and from one its first join settled.
const (
	PlacedAtCreateLabel    = "create"
	PlacedProvisionalLabel = "create_provisional"
	PlacedAtFirstJoinLabel = "first_join"
)

type compatibilityCheckKey struct{}

// ForCompatibilityCheck marks a resolve that only checks whether the caller's SDK can run the
// Episode's media and creates no SFU session, such as an admission's precondition before a waiting
// room decides. It leaves a provisional placement unsettled (see PlacedAtFirstJoin).
func ForCompatibilityCheck(ctx context.Context) context.Context {
	return context.WithValue(ctx, compatibilityCheckKey{}, true)
}

// CompatibilityCheckOnly reports whether ForCompatibilityCheck marked the request.
func CompatibilityCheckOnly(ctx context.Context) bool {
	only, _ := ctx.Value(compatibilityCheckKey{}).(bool)
	return only
}

// PlacedAtFirstJoin reports whether an Episode a request starts on the Chalk SFU is placed only
// provisionally, and placed for real at its first device join. A Tenant's server, such as a
// booking cron, creates Episodes from wherever it is hosted, so its country says nothing about
// where the class is: the class's first person decides. A person's own device places the
// Episode at once, near them.
func PlacedAtFirstJoin(ctx context.Context) bool {
	return !CallerOnDevice(ctx)
}
