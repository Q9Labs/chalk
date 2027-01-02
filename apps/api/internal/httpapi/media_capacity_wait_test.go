package httpapi

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
)

// A call refused while room starts gets 503 media.capacity_wait with its wait as Retry-After, from
// both routes that start an Episode, and still records the call's demand as a refusal. Any other
// refusal stays media.unavailable with no Retry-After.
func TestACallRefusedWhileRoomStartsIsToldHowLongToWait(t *testing.T) {
	waiting := fmt.Errorf("create the Episode: %w", mediaplane.Placement{Reason: mediaplane.PlacementCapacityWait, Wait: 12500 * time.Millisecond}.Refusal())
	if !errors.Is(waiting, mediaplane.ErrPlacementRefused) {
		t.Fatal("a capacity wait is not a placement refusal, so the window controller never sees the call")
	}
	refused := mediaplane.Placement{Reason: mediaplane.PlacementOverflowNoRoom}.Refusal()
	for name, rules := range map[string]errorRules{"episodes": episodeLifecycleRules, "public invites": publicInviteRules} {
		for _, test := range []struct {
			err        error
			code       string
			retryAfter string
		}{
			{waiting, "media.capacity_wait", "13"},
			{refused, "media.unavailable", ""},
		} {
			response := httptest.NewRecorder()
			writeAPIError(response, rules.apiError(test.err))
			if response.Code != http.StatusServiceUnavailable || response.Header().Get("Retry-After") != test.retryAfter {
				t.Errorf("%s answered %d with Retry-After %q for %v, want 503 with %q", name, response.Code, response.Header().Get("Retry-After"), test.err, test.retryAfter)
			}
			if got := rules.apiError(test.err).Code; got != test.code {
				t.Errorf("%s answered %s for %v, want %s", name, got, test.err, test.code)
			}
		}
	}
}

// A full call answers 409 episode.participant_limit_reached with no Retry-After, from every route a person joins by, so no
// client waits for room that only comes back when somebody leaves.
func TestAFullCallSaysSoAndAsksNobodyToWait(t *testing.T) {
	full := fmt.Errorf("join: %w: %w", mediaplane.ErrEpisodeFull, mediaplane.ErrProviderRateLimited)
	for name, rules := range map[string]errorRules{"episodes": episodeLifecycleRules, "public invites": publicInviteRules} {
		response := httptest.NewRecorder()
		writeAPIError(response, rules.apiError(full))
		if response.Code != http.StatusConflict || response.Header().Get("Retry-After") != "" || !strings.Contains(response.Body.String(), `"episode.participant_limit_reached"`) {
			t.Errorf("%s answered %d %s with Retry-After %q, want 409 episode.participant_limit_reached and none", name, response.Code, response.Body, response.Header().Get("Retry-After"))
		}
	}
}

// A browser reads Retry-After from a cross-origin answer only when CORS exposes it, so a call waiting for room waits
// as long as the API asked instead of the SDK's default.
func TestBrowsersCanReadHowLongToWait(t *testing.T) {
	request := httptest.NewRequest(http.MethodPost, "/v1/public/space-invite-arrivals", nil)
	request.Header.Set("Origin", "https://deployment.example")
	response, _ := serveCORSForTest(allowCORS(CORSOptions{AllowedOrigins: []string{"https://deployment.example"}}, RateLimitOptions{}), request)
	if got := response.Header().Get("Access-Control-Expose-Headers"); !strings.Contains(got, "Retry-After") {
		t.Fatalf("CORS exposes %q, want Retry-After among them", got)
	}
}
