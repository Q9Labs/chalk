package mediaplane

import "context"

type handOutKey struct{}

// WithHandOut names the media credential a participant's request came with. The media plane can give
// a connection nobody has used to two requests for one seat, and tells their pages apart by it.
func WithHandOut(ctx context.Context, credentialID string) context.Context {
	return context.WithValue(ctx, handOutKey{}, credentialID)
}

// HandOut returns the name WithHandOut set, or "".
func HandOut(ctx context.Context) string {
	id, _ := ctx.Value(handOutKey{}).(string)
	return id
}
