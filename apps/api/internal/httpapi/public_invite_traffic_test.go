package httpapi

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
)

// Play pre-launch robots created 1,800 production public Spaces that the logs could not tell from people.
func TestPublicInviteLogsLabelSyntheticTraffic(t *testing.T) {
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })

	handler := publicInviteTelemetry("public.create")(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusCreated)
	}))
	for _, tc := range []struct{ header, want string }{{"synthetic", "synthetic"}, {"", "user"}, {"anything else", "user"}} {
		logs.Reset()
		request := httptest.NewRequest(http.MethodPost, "/v1/public/spaces", nil)
		request.Header.Set(publicClientHeader, "react-native")
		request.Header.Set("CF-IPCountry", "US")
		if tc.header != "" {
			request.Header.Set(publicTrafficHeader, tc.header)
		}
		handler.ServeHTTP(httptest.NewRecorder(), request)
		var entry map[string]any
		if err := json.Unmarshal(logs.Bytes(), &entry); err != nil {
			t.Fatalf("decode log %q: %v", logs.String(), err)
		}
		if entry["traffic"] != tc.want || entry["native"] != true || entry["country"] != "US" || entry["outcome"] != "succeeded" {
			t.Fatalf("header %q logged %v, want traffic %q from a native US client", tc.header, entry, tc.want)
		}
	}
}
