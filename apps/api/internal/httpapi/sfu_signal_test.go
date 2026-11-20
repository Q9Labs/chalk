package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/q9labs/chalk/apps/api/internal/accessgrants"
	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/mediapublications"
	"github.com/q9labs/chalk/apps/api/internal/provideroperations"
	"github.com/q9labs/chalk/apps/api/internal/ratelimit"
	"github.com/q9labs/chalk/apps/api/internal/spaces"
	"github.com/q9labs/chalk/apps/api/internal/tenants"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type signalSpaces struct{ SpaceService }

func (signalSpaces) GetSpace(context.Context, utilities.ID, utilities.ID) (spaces.Space, error) {
	return spaces.Space{}, nil
}

type signalTenants struct{ TenantService }

func (signalTenants) GetTenant(context.Context, utilities.ID) (tenants.Tenant, error) {
	return tenants.Tenant{}, nil
}

type signalEpisodes struct{}

func (signalEpisodes) GetEpisode(context.Context, utilities.ID, utilities.ID, utilities.ID) (episodes.Episode, error) {
	return episodes.Episode{}, nil
}

type signalResolver struct{ service *mediaplane.Service }

func (r signalResolver) ResolveEpisode(context.Context, tenants.Tenant, spaces.Space, utilities.ID) (*mediaplane.Service, error) {
	return r.service, nil
}

// signalPlane answers every signalling call with one canned result, or with err.
type signalPlane struct{ err error }

func (signalPlane) EnsureEpisode(context.Context, mediaplane.EnsureEpisodeInput) (mediaplane.Episode, error) {
	return mediaplane.Episode{}, nil
}
func (signalPlane) CreateJoin(context.Context, mediaplane.CreateJoinInput) (mediaplane.Join, error) {
	return mediaplane.Join{}, nil
}
func (signalPlane) RemoveParticipant(context.Context, mediaplane.RemoveParticipantInput) error {
	return nil
}
func (signalPlane) EndEpisode(context.Context, mediaplane.EndEpisodeInput) error { return nil }
func (signalPlane) EpisodeUsage(context.Context, mediaplane.EpisodeUsageInput) (mediaplane.Usage, error) {
	return mediaplane.Usage{}, nil
}
func (p signalPlane) AddTracks(_ context.Context, input mediaplane.TracksRequest) (mediaplane.TracksResponse, error) {
	if p.err != nil {
		return mediaplane.TracksResponse{}, p.err
	}
	return mediaplane.TracksResponse{
		SessionDescription: &mediaplane.SessionDescription{SDP: "answer-sdp", Type: "answer"},
		Tracks:             []mediaplane.Track{{Location: "local", Mid: input.Tracks[0].Mid, TrackName: input.Tracks[0].TrackName}},
	}, nil
}
func (p signalPlane) Renegotiate(context.Context, mediaplane.RenegotiateRequest) error { return p.err }
func (p signalPlane) UpdateTracks(context.Context, mediaplane.UpdateTracksRequest) (mediaplane.TracksResponse, error) {
	if p.err != nil {
		return mediaplane.TracksResponse{}, p.err
	}
	return mediaplane.TracksResponse{Tracks: []mediaplane.Track{{Location: "remote", Mid: "3", TrackName: "video", SessionID: "session-2"}}}, nil
}
func (p signalPlane) CloseTracks(context.Context, mediaplane.CloseTracksRequest) (mediaplane.CloseTracksResponse, error) {
	if p.err != nil {
		return mediaplane.CloseTracksResponse{}, p.err
	}
	return mediaplane.CloseTracksResponse{SessionDescription: &mediaplane.SessionDescription{SDP: "answer-sdp", Type: "answer"}}, nil
}
func (p signalPlane) SubscriptionStates(context.Context, mediaplane.SubscriptionStatesRequest) ([]mediaplane.SubscriptionState, error) {
	if p.err != nil {
		return nil, p.err
	}
	return []mediaplane.SubscriptionState{{Mid: "3", SessionID: "session-2", TrackName: "video", State: mediaplane.SubscriptionActive, Revision: 4, EffectiveRID: "h"}}, nil
}

type signalRegistry struct{ err error }

func (r signalRegistry) RecordPublishedTracks(_ context.Context, input mediapublications.RecordInput) ([]mediapublications.PublishedReference, error) {
	if r.err != nil {
		return nil, r.err
	}
	return []mediapublications.PublishedReference{{Source: input.Tracks[0].Source, MID: input.Tracks[0].MID, TrackName: input.Tracks[0].TrackName, PublicationID: "publication-1"}}, nil
}
func (signalRegistry) RecordPublicationAvailability(context.Context, mediapublications.AvailabilityInput) error {
	return nil
}
func (r signalRegistry) PrepareClose(context.Context, mediapublications.CloseInput) (mediapublications.CloseDecision, error) {
	return mediapublications.CloseDecision{ProviderCloseRequired: true}, r.err
}
func (r signalRegistry) RecordClosedPublication(context.Context, mediapublications.CloseInput) error {
	return r.err
}
func (r signalRegistry) Latest(context.Context, utilities.ID, utilities.ID) (mediapublications.Snapshot, error) {
	if r.err != nil {
		return mediapublications.Snapshot{}, r.err
	}
	return mediapublications.Snapshot{Incarnation: 2, Sequence: 9, Publications: []provideroperations.Publication{{ParticipantID: signalSubject(nil).ParticipantID, Source: "camera", PublicationID: "publication-1", Enabled: true}}}, nil
}

// signalLimiter records each policy it is asked about and refuses once exhaustAfter calls have passed.
type signalLimiter struct {
	policies     []string
	exhaustAfter int
}

func (l *signalLimiter) Allow(_ context.Context, _ string, policy ratelimit.Policy, _ time.Time) ratelimit.Decision {
	l.policies = append(l.policies, policy.Name)
	if len(l.policies) > l.exhaustAfter {
		return ratelimit.Decision{State: ratelimit.Exhausted, RetryAfter: time.Second}
	}
	return ratelimit.Decision{State: ratelimit.Allowed, Remaining: 1}
}

func signalSubject(t *testing.T) accessgrants.Subject {
	id := func(value string) utilities.ID {
		parsed, err := utilities.ParseID(value)
		if err != nil {
			panic(err)
		}
		return parsed
	}
	return accessgrants.Subject{
		TenantID:              id("11111111-1111-4111-8111-111111111111"),
		SpaceID:               id("22222222-2222-4222-8222-222222222222"),
		EpisodeID:             id("33333333-3333-4333-8333-333333333333"),
		ParticipantID:         id("44444444-4444-4444-8444-444444444444"),
		ParticipantGeneration: 7,
		Provider:              string(mediaplane.ProviderChalkSFU),
		ConnectionID:          "connection-123",
	}
}

func signalRouter(t *testing.T, plane signalPlane, registry signalRegistry, limiter *signalLimiter) http.Handler {
	t.Helper()
	service := mediaplane.NewServiceForProvider(mediaplane.ProviderChalkSFU, plane)
	subject := signalSubject(t)
	router := chi.NewRouter()
	router.Use(func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			next.ServeHTTP(w, r.WithContext(accessgrants.WithSubject(r.Context(), subject)))
		})
	})
	router.Route("/v1", func(v1 chi.Router) {
		sfuSignalEndpoint(signalSpaces{}, signalEpisodes{}, signalTenants{}, signalResolver{service: &service}, registry).Mount(v1, RateLimitOptions{Limiter: limiter, Now: time.Now})
	})
	return router
}

func signalPath() string {
	subject := signalSubject(nil)
	return fmt.Sprintf("/v1/tenants/%s/spaces/%s/episodes/%s/participants/%s/media/sfu/signal", subject.TenantID, subject.SpaceID, subject.EpisodeID, subject.ParticipantID)
}

type signalOutcome struct {
	status   int
	body     string
	policies []string
}

func callSignal(t *testing.T, plane signalPlane, registry signalRegistry, exhaustAfter int, body string) signalOutcome {
	t.Helper()
	limiter := &signalLimiter{exhaustAfter: exhaustAfter}
	request := httptest.NewRequest(http.MethodPost, signalPath(), strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	recorder := httptest.NewRecorder()
	signalRouter(t, plane, registry, limiter).ServeHTTP(recorder, request)
	return signalOutcome{status: recorder.Code, body: strings.TrimSpace(recorder.Body.String()), policies: limiter.policies}
}

type signalCase struct {
	name    string
	unified string
}

const renegotiateSignal = `{"op":"renegotiate","connection_id":"connection-123","session_description":{"sdp":"answer-sdp","type":"answer"}}`

var signalCases = []signalCase{
	{"publications", `{"op":"publications"}`},
	{"subscriptions", `{"op":"subscriptions"}`},
	{
		"tracks",
		`{"op":"tracks","allow_partial_remote_tracks":true,"replacement_cause":"ice_failed","connection_id":"connection-123","session_description":{"sdp":"offer-sdp","type":"offer"},"tracks":[{"location":"local","mid":"0","trackName":"camera","source":"camera"}]}`,
	},
	{
		"tracks_pull_published",
		`{"op":"tracks","allow_partial_remote_tracks":true,"connection_id":"connection-123","tracks":[],"pull_published_audio":true}`,
	},
	{
		"tracks_close",
		`{"op":"tracks_close","connection_id":"connection-123","session_description":{"sdp":"offer-sdp","type":"offer"},"close_tracks":[{"mid":"0","source":"camera","publication_id":"publication-1"}],"force":true}`,
	},
	{
		"tracks_update",
		`{"op":"tracks_update","connection_id":"connection-123","tracks":[{"location":"remote","mid":"3","trackName":"video","sessionId":"session-2","paused":true}]}`,
	},
	{
		"renegotiate",
		renegotiateSignal,
	},
}

// The writes charge the authenticated write quota and the two reads charge none.
func TestSFUSignalChargesEachOperationItsOwnQuota(t *testing.T) {
	for _, operation := range signalCases {
		outcome := callSignal(t, signalPlane{}, signalRegistry{}, 1000, operation.unified)
		var want []string
		if operation.name != "publications" && operation.name != "subscriptions" {
			want = []string{ratelimit.PolicyNameAuthenticatedWrite}
		}
		if !slices.Equal(outcome.policies, want) {
			t.Errorf("%s charged %v, want %v", operation.name, outcome.policies, want)
		}
		exhausted := callSignal(t, signalPlane{}, signalRegistry{}, 0, operation.unified)
		wantStatus := http.StatusOK
		if len(want) != 0 {
			wantStatus = http.StatusTooManyRequests
		}
		if exhausted.status != wantStatus {
			t.Errorf("%s with no quota answered %d %s, want %d", operation.name, exhausted.status, exhausted.body, wantStatus)
		}
	}
}

func TestSFUSignalReportsBackendErrors(t *testing.T) {
	for _, tc := range []struct {
		name     string
		plane    signalPlane
		registry signalRegistry
		body     string
		want     int
	}{
		{"media plane unavailable", signalPlane{err: mediaplane.ErrPlaneUnavailable}, signalRegistry{}, renegotiateSignal, http.StatusServiceUnavailable},
		{"connection not found", signalPlane{err: mediaplane.ErrConnectionNotFound}, signalRegistry{}, renegotiateSignal, http.StatusNotFound},
		{"invalid signal request", signalPlane{err: mediaplane.ErrInvalidSignalRequest}, signalRegistry{}, renegotiateSignal, http.StatusBadRequest},
		{"registry unavailable", signalPlane{}, signalRegistry{err: mediapublications.ErrUnavailable}, `{"op":"publications"}`, http.StatusServiceUnavailable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			outcome := callSignal(t, tc.plane, tc.registry, 1000, tc.body)
			if outcome.status != tc.want {
				t.Errorf("signal route answered %d %s, want %d", outcome.status, outcome.body, tc.want)
			}
		})
	}
}

func TestSFUSignalRefusesAnUnknownOperationOrField(t *testing.T) {
	for name, body := range map[string]string{
		"missing op":    `{}`,
		"unknown op":    `{"op":"teleport"}`,
		"unknown field": `{"op":"publications","extra":true}`,
	} {
		outcome := callSignal(t, signalPlane{}, signalRegistry{}, 1000, body)
		if outcome.status != http.StatusBadRequest {
			t.Errorf("%s answered %d %s, want 400", name, outcome.status, outcome.body)
		}
	}
}

// The contract of the unified route has to admit every body the operations send and receive.
func TestSFUSignalContractAdmitsEveryOperationBody(t *testing.T) {
	strict := func(raw string, target any) error {
		decoder := json.NewDecoder(bytes.NewReader([]byte(raw)))
		decoder.DisallowUnknownFields()
		return decoder.Decode(target)
	}
	for _, operation := range signalCases {
		if err := strict(operation.unified, &sfuSignalRequest{}); err != nil {
			t.Errorf("%s request: %v", operation.name, err)
		}
		response := callSignal(t, signalPlane{}, signalRegistry{}, 1000, operation.unified)
		if response.status != http.StatusOK {
			t.Fatalf("%s answered %d %s, want 200", operation.name, response.status, response.body)
		}
		if err := strict(response.body, &sfuSignalResponse{}); err != nil {
			t.Errorf("%s response %s: %v", operation.name, response.body, err)
		}
	}
}

type signalOrigins map[string]bool

func (o signalOrigins) AllowsOrigin(_ context.Context, _ utilities.ID, origin string) (bool, error) {
	return o[origin], nil
}

// One preflight covers a whole join for ten minutes, and the longer cache never
// lets in an origin the Tenant does not allow: a refused preflight sends no
// allow headers and no Max-Age, and the real request repeats the same check.
func TestTenantOriginPreflightCachesForTenMinutesAndStillRefusesOtherOrigins(t *testing.T) {
	handler := allowCORS(CORSOptions{TenantOrigins: signalOrigins{"https://customer.example": true}}, RateLimitOptions{})(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	preflight := func(origin string) *httptest.ResponseRecorder {
		request := httptest.NewRequest(http.MethodOptions, signalPath(), nil)
		request.Header.Set("Origin", origin)
		request.Header.Set("Access-Control-Request-Method", http.MethodPost)
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, request)
		return recorder
	}

	allowed := preflight("https://customer.example")
	if allowed.Code != http.StatusNoContent || allowed.Header().Get("Access-Control-Allow-Origin") != "https://customer.example" || allowed.Header().Get("Access-Control-Max-Age") != "600" {
		t.Errorf("allowed origin got %d, allow-origin %q, max-age %q; want 204, its origin, 600", allowed.Code, allowed.Header().Get("Access-Control-Allow-Origin"), allowed.Header().Get("Access-Control-Max-Age"))
	}
	refused := preflight("https://attacker.example")
	if refused.Code != http.StatusForbidden || refused.Header().Get("Access-Control-Allow-Origin") != "" || refused.Header().Get("Access-Control-Max-Age") != "" {
		t.Errorf("refused origin got %d, allow-origin %q, max-age %q; want 403 and neither header", refused.Code, refused.Header().Get("Access-Control-Allow-Origin"), refused.Header().Get("Access-Control-Max-Age"))
	}
}

// A browser may hold a cached preflight for ten minutes after the Tenant removes
// an origin, but every real request repeats the origin check: the removed origin
// gets no allow headers on its POST, so the browser withholds the response.
func TestSignalPostFromOriginRemovedAfterPreflightGetsNoAllowHeaders(t *testing.T) {
	origins := signalOrigins{"https://customer.example": true}
	handler := allowCORS(CORSOptions{TenantOrigins: origins}, RateLimitOptions{})(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	post := func() *httptest.ResponseRecorder {
		request := httptest.NewRequest(http.MethodPost, signalPath(), strings.NewReader(`{"op":"publications"}`))
		request.Header.Set("Origin", "https://customer.example")
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, request)
		return recorder
	}

	if before := post(); before.Header().Get("Access-Control-Allow-Origin") != "https://customer.example" {
		t.Fatalf("allowed origin POST got allow-origin %q, want its origin", before.Header().Get("Access-Control-Allow-Origin"))
	}
	delete(origins, "https://customer.example")
	after := post()
	if after.Header().Get("Access-Control-Allow-Origin") != "" || after.Header().Get("Access-Control-Allow-Credentials") != "" || after.Header().Get("Access-Control-Max-Age") != "" {
		t.Errorf("removed origin POST got allow-origin %q, credentials %q, max-age %q; want none", after.Header().Get("Access-Control-Allow-Origin"), after.Header().Get("Access-Control-Allow-Credentials"), after.Header().Get("Access-Control-Max-Age"))
	}
}

type signalVerifier struct {
	subject accessgrants.Subject
	err     error
}

func (v signalVerifier) Verify(context.Context, string) (accessgrants.Subject, error) {
	return v.subject, v.err
}

type signalAuthorizer struct {
	active bool
	err    error
}

func (a signalAuthorizer) AuthorizeActiveParticipant(context.Context, accessgrants.Subject) (bool, error) {
	return a.active, a.err
}

func TestSFUSignalChecksParticipantCredentials(t *testing.T) {
	foreign := func(change func(*accessgrants.Subject)) accessgrants.Subject {
		subject := signalSubject(t)
		change(&subject)
		return subject
	}
	another := mustSignalID("55555555-5555-4555-8555-555555555555")
	cases := []struct {
		name       string
		header     string
		verifier   signalVerifier
		authorizer signalAuthorizer
		want       int
	}{
		{"missing credential", "", signalVerifier{subject: signalSubject(t)}, signalAuthorizer{active: true}, http.StatusUnauthorized},
		{"not a bearer credential", "Basic abc", signalVerifier{subject: signalSubject(t)}, signalAuthorizer{active: true}, http.StatusUnauthorized},
		{"invalid signature", "Bearer token", signalVerifier{err: accessgrants.ErrInvalidSignature}, signalAuthorizer{active: true}, http.StatusUnauthorized},
		{"expired credential", "Bearer token", signalVerifier{err: accessgrants.ErrExpired}, signalAuthorizer{active: true}, http.StatusUnauthorized},
		{"verifier unavailable", "Bearer token", signalVerifier{err: context.DeadlineExceeded}, signalAuthorizer{active: true}, http.StatusServiceUnavailable},
		{"another participant", "Bearer token", signalVerifier{subject: foreign(func(s *accessgrants.Subject) { s.ParticipantID = another })}, signalAuthorizer{active: true}, http.StatusForbidden},
		{"another Episode", "Bearer token", signalVerifier{subject: foreign(func(s *accessgrants.Subject) { s.EpisodeID = another })}, signalAuthorizer{active: true}, http.StatusForbidden},
		{"another Tenant", "Bearer token", signalVerifier{subject: foreign(func(s *accessgrants.Subject) { s.TenantID = another })}, signalAuthorizer{active: true}, http.StatusForbidden},
		{"another connection", "Bearer token", signalVerifier{subject: foreign(func(s *accessgrants.Subject) { s.ConnectionID = "connection-other" })}, signalAuthorizer{active: true}, http.StatusForbidden},
		{"stale generation", "Bearer token", signalVerifier{subject: signalSubject(t)}, signalAuthorizer{err: accessgrants.ErrGenerationMismatch}, http.StatusForbidden},
		{"inactive participant", "Bearer token", signalVerifier{subject: signalSubject(t)}, signalAuthorizer{active: false}, http.StatusForbidden},
		{"authorizer unavailable", "Bearer token", signalVerifier{subject: signalSubject(t)}, signalAuthorizer{err: context.DeadlineExceeded}, http.StatusServiceUnavailable},
	}
	for _, c := range cases {
		for _, operation := range signalCases {
			t.Run(c.name+"/"+operation.name, func(t *testing.T) {
				service := mediaplane.NewServiceForProvider(mediaplane.ProviderChalkSFU, signalPlane{})
				router := chi.NewRouter()
				router.Route("/v1", func(v1 chi.Router) {
					v1.Group(func(r chi.Router) {
						r.Use(requireParticipantMedia(c.verifier, c.authorizer))
						sfuSignalEndpoint(signalSpaces{}, signalEpisodes{}, signalTenants{}, signalResolver{service: &service}, signalRegistry{}).Mount(r, RateLimitOptions{Limiter: &signalLimiter{exhaustAfter: 1000}, Now: time.Now})
					})
				})
				request := httptest.NewRequest(http.MethodPost, signalPath(), strings.NewReader(operation.unified))
				request.Header.Set("Content-Type", "application/json")
				if c.header != "" {
					request.Header.Set("Authorization", c.header)
				}
				recorder := httptest.NewRecorder()
				router.ServeHTTP(recorder, request)
				want := c.want
				// The two reads name no connection in their request, so a credential for another connection still reads.
				if c.name == "another connection" && (operation.name == "publications" || operation.name == "subscriptions") {
					want = http.StatusOK
				}
				if recorder.Code != want {
					t.Errorf("signal route answered %d %s, want %d", recorder.Code, recorder.Body, want)
				}
			})
		}
	}
}

func mustSignalID(value string) utilities.ID {
	parsed, err := utilities.ParseID(value)
	if err != nil {
		panic(err)
	}
	return parsed
}
