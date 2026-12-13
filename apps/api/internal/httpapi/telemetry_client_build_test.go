package httpapi

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"go.opentelemetry.io/otel/propagation"

	"github.com/q9labs/chalk/apps/api/internal/obs"
	"github.com/q9labs/chalk/apps/api/internal/sdktelemetry"
	"github.com/q9labs/chalk/apps/api/internal/telemetrydelivery"
)

// clientRecord is a kernel record as a native SDK sends it: its own build names the app and SDK versions.
func clientRecord(seq int, extra string) string {
	return fmt.Sprintf(`{"kind":"fact","name":"client.call_ended","event_id":"9a4f0000-0000-4000-8000-%012d","seq":%d,`+
		`"client_session_id":"7c9e6679-7425-40de-944b-e07fc1f90ae7","end_reason":"connection_lost","module":"sdk","env":"test",`+
		`"platform":"ios","app_version":"2.4.1","sdk_version":"0.9.0","schema_ver":%q,"clock_state":"synced","est_server_ms":1795600001200,`+
		`"clock_err_ms":40,"client_mono_ms":812.5,"client_wall_ms":1795600001190,"clock_epoch":0%s}`, seq, seq, obs.SchemaVer, extra)
}

// postWithBaggage sends a batch the way the otelhttp middleware sees it in production: baggage extracted into the context.
func (f telemetryFixture) postWithBaggage(baggage, body string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(http.MethodPost, f.path+ledgerRoute, strings.NewReader(body))
	request.Header.Set("Authorization", "Bearer "+f.mediaToken)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("User-Agent", "ChalkMeet/2 CFNetwork/1568 Darwin/24.0.0")
	request.Header.Set("baggage", baggage)
	request = request.WithContext(propagation.Baggage{}.Extract(request.Context(), propagation.HeaderCarrier(request.Header)))
	recorder := httptest.NewRecorder()
	f.router.ServeHTTP(recorder, request)
	return recorder
}

// stampLedger keeps the stamp the route hands the ledger, which writes it onto every committed row.
type stampLedger struct {
	*telemetrydelivery.MemoryLedger
	stamp *sdktelemetry.Stamp
}

func (l stampLedger) Admit(ctx context.Context, identity telemetrydelivery.Identity, batch sdktelemetry.Request, received time.Time, stamp sdktelemetry.Stamp) (telemetrydelivery.Admission, error) {
	*l.stamp = stamp
	return l.MemoryLedger.Admit(ctx, identity, batch, received, stamp)
}

func stampField(stamp []any, key string) (any, int) {
	var value any
	count := 0
	for i := 0; i+1 < len(stamp); i += 2 {
		if stamp[i] == key {
			value, count = stamp[i+1], count+1
		}
	}
	return value, count
}

func TestTelemetryNamesTheNativeHostAppOnEveryRowAndTheRequestLog(t *testing.T) {
	var stamp sdktelemetry.Stamp
	f := newTelemetryFixtureWith(t, telemetrySubject(t), func(ledger *telemetrydelivery.MemoryLedger) TelemetryLedger {
		return stampLedger{ledger, &stamp}
	})
	body := ledgerBody(ledgerSource, ledgerBatch, 2, ledgerEvent(0), clientRecord(1, ""))
	recorder := f.postWithBaggage("session.id=7c9e6679-7425-40de-944b-e07fc1f90ae7,host_app_id=com.chalkmeet.app,app_version=2.4.1,sdk_version=0.9.0", body)
	if recorder.Code != http.StatusOK || strings.Contains(recorder.Body.String(), `"rejected":1`) {
		t.Fatalf("response = %d %s, want both records taken", recorder.Code, recorder.Body.String())
	}
	for key, want := range map[string]any{"host_app_id": "com.chalkmeet.app", "app_version": "2.4.1", "sdk_version": "0.9.0"} {
		if value, count := stampField(stamp.Legacy, key); value != want || count != 1 {
			t.Errorf("legacy stamp %s = %v (%d times), want %v once", key, value, count, want)
		}
	}
	// A record carries its app and SDK versions in its own build, so the API adds only the host app.
	if value, count := stampField(stamp.Record, "host_app_id"); value != "com.chalkmeet.app" || count != 1 {
		t.Errorf("record stamp host_app_id = %v (%d times), want com.chalkmeet.app once", value, count)
	}
	if _, count := stampField(stamp.Record, "app_version"); count != 0 {
		t.Errorf("record stamp repeats app_version, which the record already carries")
	}
	requests := f.rows(t, "http.request")
	if len(requests) != 1 || requests[0]["host_app_id"] != "com.chalkmeet.app" || requests[0]["sdk_version"] != "0.9.0" {
		t.Errorf("request log rows = %v, want one naming the host app and SDK version", requests)
	}
}

func TestTelemetryDropsFreeTextBaggageAndRefusesARecordNamingItsOwnHostApp(t *testing.T) {
	f := newTelemetryFixture(t)
	body := ledgerBody(ledgerSource, ledgerBatch, 2, ledgerEvent(0), clientRecord(1, `,"host_app_id":"com.other.app"`))
	recorder := f.postWithBaggage("host_app_id=hello%20there,app_version=", body)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", recorder.Code, recorder.Body.String())
	}
	if strings.Contains(f.logs.String(), "hello") || strings.Contains(f.logs.String(), "com.other.app") {
		t.Fatalf("client text reached the log:\n%s", f.logs.String())
	}
	if rejected := f.rows(t, "sdk.telemetry.rejected"); len(rejected) != 1 {
		t.Fatalf("rejected rows = %v, want the record that named its own host app", rejected)
	}
}
