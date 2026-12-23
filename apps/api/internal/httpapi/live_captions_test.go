package httpapi

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/accessgrants"
	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/livecaptions"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/mediapublications"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

type noPublications struct{}

func (noPublications) Latest(context.Context, utilities.ID, utilities.ID) (mediapublications.Snapshot, error) {
	return mediapublications.Snapshot{}, nil
}

type captionWorkerVerifier workeridentity.Identity

func (v captionWorkerVerifier) Verify(*http.Request) (workeridentity.Identity, error) {
	return workeridentity.Identity(v), nil
}

type captionEpisode struct {
	*admissionLifecycleProbe
	episode episodes.Episode
}

func (e captionEpisode) GetEpisode(context.Context, utilities.ID, utilities.ID, utilities.ID) (episodes.Episode, error) {
	return e.episode, nil
}

type everyoneActive struct{}

func (everyoneActive) AuthorizeActiveParticipant(context.Context, accessgrants.Subject) (bool, error) {
	return true, nil
}

type captionStack struct {
	server  *httptest.Server
	worker  http.Handler
	viewers *livecaptions.Service
	episode utilities.ID
}

func newCaptionStack(t *testing.T, listed bool, role workeridentity.Role) captionStack {
	t.Helper()
	tenantID := mustID(t, "11111111-1111-4111-8111-111111111111")
	spaceID := mustID(t, "22222222-2222-4222-8222-222222222222")
	episodeID := mustID(t, "33333333-3333-4333-8333-333333333333")
	participantID := mustID(t, "44444444-4444-4444-8444-444444444444")
	workerID := mustID(t, "55555555-5555-4555-8555-555555555555")
	allowed := []utilities.ID{participantID}
	if listed {
		allowed = append(allowed, spaceID)
	}
	captions := livecaptions.New(allowed, noPublications{})
	episode := episodes.Episode{ID: episodeID, TenantID: tenantID, SpaceID: spaceID, Status: episodes.EpisodeStatusActive,
		ConfigSnapshot: json.RawMessage(`{"media_plane_binding":{"schema_version":"` + mediaplane.BindingSchemaVersion + `","provider":"chalk_sfu","configuration_source":"` + mediaplane.BindingSourceDeploymentDefault + `","adapter_fingerprint":"` + strings.Repeat("a", 64) + `","node":"sfu-1"}}`)}
	router := NewRouter(Options{
		ParticipantMediaVerify: participantLobbyVerifier{subject: accessgrants.Subject{TenantID: tenantID, SpaceID: spaceID, EpisodeID: episodeID, ParticipantID: participantID, ParticipantGeneration: 1}},
		ParticipantMediaActive: everyoneActive{},
		Episodes:               captionEpisode{admissionLifecycleProbe: &admissionLifecycleProbe{}, episode: episode},
		LiveCaptions: LiveCaptionsOptions{Viewers: captions, WorkerOf: func(node string) utilities.ID {
			if node != "sfu-1" {
				t.Errorf("captions asked for node %q, want the one that carries the call", node)
			}
			return workerID
		}},
	})
	server := httptest.NewUnstartedServer(router)
	server.Config.ReadTimeout = 200 * time.Millisecond
	server.Config.WriteTimeout = 200 * time.Millisecond
	server.Start()
	t.Cleanup(server.Close)
	return captionStack{
		server: server, viewers: captions, episode: episodeID,
		worker: newLiveCaptionWorkerRouter(captions, captionWorkerVerifier{WorkerID: workerID, Role: role}),
	}
}

func (s captionStack) watch(t *testing.T, query string) *http.Response {
	t.Helper()
	request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, s.server.URL+"/v1/live-captions"+query, http.NoBody)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer credential")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = response.Body.Close() })
	return response
}

func (s captionStack) send(method, path, body string) *httptest.ResponseRecorder {
	response := httptest.NewRecorder()
	s.worker.ServeHTTP(response, httptest.NewRequest(method, path, strings.NewReader(body)))
	return response
}

func TestLiveCaptionsReachAViewerAfterTheServerTimeouts(t *testing.T) {
	stack := newCaptionStack(t, true, workeridentity.RoleCapture)
	response := stack.watch(t, "?language=ur")
	if response.StatusCode != http.StatusOK || response.Header.Get("Content-Type") != "text/event-stream" {
		t.Fatalf("watch = %d %q", response.StatusCode, response.Header.Get("Content-Type"))
	}
	time.Sleep(500 * time.Millisecond)
	if work := stack.send(http.MethodGet, "/internal/v1/live-captions/work", ""); work.Code != http.StatusOK || !strings.Contains(work.Body.String(), `"languages":["ur"]`) {
		t.Fatalf("work = %d %s, want this call in Urdu", work.Code, work.Body.String())
	}
	body := `{"episode_id":"` + stack.episode.String() + `","lines":[{"id":"1","participant_id":"` + stack.episode.String() + `","language":"ur","text":"صبح بخیر","final":true},{"id":"1","participant_id":"` + stack.episode.String() + `","language":"original","text":"Good morning","final":true}]}`
	if sent := stack.send(http.MethodPost, "/internal/v1/live-captions/updates", body); sent.Code != http.StatusNoContent {
		t.Fatalf("publish = %d %s", sent.Code, sent.Body.String())
	}
	lines := bufio.NewScanner(response.Body)
	for lines.Scan() {
		data, ok := strings.CutPrefix(lines.Text(), "data: ")
		if !ok {
			continue
		}
		var update livecaptions.Update
		if err := json.Unmarshal([]byte(data), &update); err != nil {
			t.Fatal(err)
		}
		if len(update.Lines) != 1 || update.Lines[0].Text != "صبح بخیر" {
			t.Fatalf("viewer read %+v, want only the Urdu line", update.Lines)
		}
		return
	}
	t.Fatalf("stream ended before a caption: %v", lines.Err())
}

func TestLiveCaptionsRefusals(t *testing.T) {
	if got := newCaptionStack(t, false, workeridentity.RoleCapture).watch(t, "?language=ur").StatusCode; got != http.StatusNotFound {
		t.Errorf("a Space nobody listed answered %d, want 404", got)
	}
	if got := newCaptionStack(t, true, workeridentity.RoleCapture).watch(t, "?language=klingon").StatusCode; got != http.StatusBadRequest {
		t.Errorf("an unknown language answered %d, want 400", got)
	}
	render := newCaptionStack(t, true, workeridentity.RoleRender)
	if got := render.send(http.MethodGet, "/internal/v1/live-captions/work", "").Code; got != http.StatusForbidden {
		t.Errorf("a render worker asking for work got %d, want 403", got)
	}
	unwatched := newCaptionStack(t, true, workeridentity.RoleCapture)
	if got := unwatched.send(http.MethodPost, "/internal/v1/live-captions/updates", `{"episode_id":"`+unwatched.episode.String()+`"}`).Code; got != http.StatusNotFound {
		t.Errorf("captions for a call without viewers got %d, want 404", got)
	}
}

func TestLiveCaptionRouteIsAbsentUntilConfigured(t *testing.T) {
	response := httptest.NewRecorder()
	NewRouter(Options{}).ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/v1/live-captions?language=ur", http.NoBody))
	if response.Code != http.StatusNotFound {
		t.Errorf("an API with no caption Spaces answered %d, want 404", response.Code)
	}
}
