package observability

import (
	"context"
	"regexp"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/baggage"
	"go.opentelemetry.io/otel/sdk/trace"
)

// SessionIDKey is the OpenTelemetry attribute and W3C baggage member that carry
// the client session: one run of a Chalk app on one device. It is unrelated to
// Episodes and to provider or dashboard login sessions.
const SessionIDKey = "session.id"

var sessionIDPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

// SessionIDFromContext returns the session ID the client sent in `baggage`.
// The otelhttp server middleware extracts the header into the context; values
// that are not a lowercase UUID are ignored so clients cannot inject free text
// into spans or logs.
func SessionIDFromContext(ctx context.Context) (string, bool) {
	value := baggage.FromContext(ctx).Member(SessionIDKey).Value()
	return value, sessionIDPattern.MatchString(value)
}

// clientBuildKeys are the baggage members a native SDK names its host app and
// versions with, because its User-Agent is bare CFNetwork or okhttp. They are
// the registry's build field names (obs.FieldHostAppID, FieldAppVersion,
// FieldSDKVersion), which this package sits below. Older clients send none.
var clientBuildKeys = []string{"host_app_id", "app_version", "sdk_version"}

var clientBuildValue = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$`)

// ClientBuild returns the client's host app and versions from `baggage` as
// key/value pairs. A value outside a short bundle ID or version alphabet is
// dropped, so clients cannot inject free text into spans or logs.
func ClientBuild(ctx context.Context) []any {
	members := baggage.FromContext(ctx)
	var fields []any
	for _, key := range clientBuildKeys {
		if value := members.Member(key).Value(); clientBuildValue.MatchString(value) {
			fields = append(fields, key, value)
		}
	}
	return fields
}

// sessionSpanProcessor copies the session ID and the client build onto every
// span started under a request, including database and provider spans, not
// only the server span.
type sessionSpanProcessor struct{}

func (sessionSpanProcessor) OnStart(ctx context.Context, span trace.ReadWriteSpan) {
	if sessionID, ok := SessionIDFromContext(ctx); ok {
		span.SetAttributes(attribute.String(SessionIDKey, sessionID))
	}
	build := ClientBuild(ctx)
	for i := 0; i+1 < len(build); i += 2 {
		span.SetAttributes(attribute.String(build[i].(string), build[i+1].(string)))
	}
}

func (sessionSpanProcessor) OnEnd(trace.ReadOnlySpan)         {}
func (sessionSpanProcessor) Shutdown(context.Context) error   { return nil }
func (sessionSpanProcessor) ForceFlush(context.Context) error { return nil }
