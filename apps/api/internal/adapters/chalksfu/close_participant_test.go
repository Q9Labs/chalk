package chalksfu

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// A node that predates the route answers its mux's plain 404, which must not read as a removal done.
func TestCloseParticipantTellsAnOldNodeFromAFailedOne(t *testing.T) {
	scope := mediaplane.Scope{TenantID: "tenant", EpisodeID: "episode", ParticipantID: "mallory", Generation: 2}
	for name, tc := range map[string]struct {
		answer http.HandlerFunc
		want   error
	}{
		"closed":   {func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }, nil},
		"old node": {http.NotFound, mediaplane.ErrUnsupportedOperation},
		"failed":   {func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusInternalServerError) }, mediaplane.ErrProviderFailed},
	} {
		t.Run(name, func(t *testing.T) {
			var sent protocol.RemoveParticipantRequest
			mux := http.NewServeMux()
			mux.HandleFunc("POST "+protocol.RouteParticipantsRemove, func(w http.ResponseWriter, r *http.Request) {
				_ = json.NewDecoder(r.Body).Decode(&sent)
				tc.answer(w, r)
			})
			server := httptest.NewServer(mux)
			defer server.Close()
			base, err := url.Parse(server.URL)
			if err != nil {
				t.Fatal(err)
			}
			if err := (&Adapter{base: base, client: server.Client()}).CloseParticipant(t.Context(), scope); !errors.Is(err, tc.want) {
				t.Errorf("CloseParticipant() = %v, want %v", err, tc.want)
			}
			if sent.Scope != wireScopeOf(scope) {
				t.Errorf("sent scope %+v, want %+v", sent.Scope, scope)
			}
		})
	}
}
