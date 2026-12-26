package chalksfu

import (
	"context"
	"net/http"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
	"go.opentelemetry.io/otel/propagation"
)

type reuseUnusedKey struct{}

// withReuseUnused marks a create that may return the participant's unused session.
func withReuseUnused(ctx context.Context, reuse bool) context.Context {
	return context.WithValue(ctx, reuseUnusedKey{}, reuse)
}

// setRequestHeaders sets what every control request carries beside its body. An older node ignores a
// header it does not know, where it would refuse an unknown body field.
func setRequestHeaders(ctx context.Context, header http.Header) {
	header.Set("Content-Type", "application/json")
	header.Set("Accept", "application/json")
	propagation.TraceContext{}.Inject(ctx, propagation.HeaderCarrier(header))
	if handOut := mediaplane.HandOut(ctx); handOut != "" {
		header.Set(protocol.HeaderHandOut, handOut)
	}
	if reuse, _ := ctx.Value(reuseUnusedKey{}).(bool); reuse {
		header.Set(protocol.HeaderReuseUnused, "true")
	}
}
