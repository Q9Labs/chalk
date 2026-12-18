package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/q9labs/chalk/apps/api/internal/authentication"
	"github.com/q9labs/chalk/apps/api/internal/authorization"
	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/observability"
)

// createEpisodeCountryProbe keeps the caller country placement would read when it creates the Episode.
type createEpisodeCountryProbe struct {
	admissionLifecycleProbe
	country string
	calls   int
}

func (p *createEpisodeCountryProbe) CreateEpisode(ctx context.Context, input episodes.CreateEpisodeInput) (episodes.Episode, error) {
	p.country, p.calls = mediaplane.CallerCountry(ctx), p.calls+1
	return episodes.Episode{TenantID: input.TenantID, SpaceID: input.SpaceID}, nil
}

// createEpisodeWithCountry creates an Episode as principal with body, and returns the placement country,
// the response status and the request's logs.
func createEpisodeWithCountry(t *testing.T, principal authentication.Principal, body string) (string, int, string) {
	t.Helper()
	tenantID := mustID(t, "11111111-1111-4111-8111-111111111111")
	spaceID := mustID(t, "22222222-2222-4222-8222-222222222222")
	logs := &bytes.Buffer{}
	probe := &createEpisodeCountryProbe{}
	router := chi.NewRouter()
	router.Use(observability.RequestMiddleware(slog.New(slog.NewJSONHandler(logs, nil))))
	router.Use(func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			next.ServeHTTP(w, r.WithContext(authentication.ContextWithPrincipal(r.Context(), principal)))
		})
	})
	policy := authorization.NewTenantPolicy(admissionMemberships{}, admissionTenants{serviceID: "backend"})
	createEpisodeEndpoint(probe, policy).Mount(router, RateLimitOptions{})
	request := httptest.NewRequest(http.MethodPost, "/tenants/"+tenantID.String()+"/spaces/"+spaceID.String()+"/episodes", strings.NewReader(body))
	request.Header.Set(idempotencyKeyHeader, "create-episode-1")
	// The edge's header never reaches episode creation: a Tenant's server calls it from where it is hosted.
	request.Header.Set("CF-IPCountry", "PK")
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)
	if response.Code == http.StatusCreated && probe.calls != 1 {
		t.Fatalf("service calls = %d, want 1", probe.calls)
	}
	return probe.country, response.Code, logs.String()
}

func countryBody(t *testing.T, country string) string {
	t.Helper()
	body, err := json.Marshal(map[string]any{"country": country})
	if err != nil {
		t.Fatal(err)
	}
	return string(body)
}

// A Tenant's server can say where a class's people are in any common spelling, and placement gets the
// alpha-2 code its region table is keyed by.
func TestCreateEpisodeCountryHintNormalizesForBackendCallers(t *testing.T) {
	backends := map[string]authentication.Principal{
		"tenant API key":    {Kind: authentication.PrincipalAPIKey, TenantID: mustID(t, "11111111-1111-4111-8111-111111111111"), APIKeyID: mustID(t, "55555555-5555-4555-8555-555555555555"), Scopes: []authentication.Scope{authentication.ScopeEpisodesWrite}},
		"service principal": {Kind: authentication.PrincipalService, ServiceID: "backend", Scopes: []authentication.Scope{authentication.ScopeEpisodesWrite}},
	}
	hints := map[string]string{
		"SA": "SA", " sa ": "SA", "SAU": "SA", "KSA": "SA", "Saudi Arabia": "SA", "  saudi   ARABIA ": "SA",
		"UK": "GB", "United Kingdom": "GB", "GBR": "GB", "gb": "GB",
		"UAE": "AE", "United Arab Emirates": "AE", "ARE": "AE",
		"USA": "US", "United States": "US", "PK": "PK", "Pakistan": "PK", "PAK": "PK",
		"The Netherlands": "NL", "State of Kuwait": "KW", "Arab Republic of Egypt": "EG", "State of Palestine": "PS", "Republic of Korea": "KR", "Côte d’Ivoire": "CI", "Turkey": "TR", "Türkiye": "TR",
	}
	for name, principal := range backends {
		for hint, want := range hints {
			country, status, logs := createEpisodeWithCountry(t, principal, countryBody(t, hint))
			if status != http.StatusCreated || country != want {
				t.Errorf("%s hint %q gave status %d country %q, want 201 %q", name, hint, status, country, want)
			}
			if strings.Contains(logs, "country_hint_unrecognized") {
				t.Errorf("%s hint %q logged as unrecognized: %s", name, hint, logs)
			}
		}
	}
}

// A person's own browser session cannot pick its node: its body country is ignored.
func TestCreateEpisodeCountryHintIgnoredForSessions(t *testing.T) {
	session := authentication.Principal{Kind: authentication.PrincipalUser, UserID: mustID(t, "77777777-7777-4777-8777-777777777777")}
	for _, hint := range []string{"SA", "Mars"} {
		country, status, logs := createEpisodeWithCountry(t, session, countryBody(t, hint))
		if status != http.StatusCreated || country != "" {
			t.Errorf("session hint %q gave status %d country %q, want 201 and no country", hint, status, country)
		}
		if strings.Contains(logs, "country_hint_unrecognized") {
			t.Errorf("session hint %q was logged: %s", hint, logs)
		}
	}
}

// No country, Cloudflare's unknown and Tor values, and nonsense all create the class on default
// placement; only nonsense is logged, so a Tenant's bad input shows up without blocking a class.
func TestCreateEpisodeCountryHintFallsBackWithoutFailing(t *testing.T) {
	backend := authentication.Principal{Kind: authentication.PrincipalService, ServiceID: "backend", Scopes: []authentication.Scope{authentication.ScopeEpisodesWrite}}
	for body, wantWarning := range map[string]bool{
		`{}`: false, countryBody(t, ""): false, countryBody(t, "  "): false, countryBody(t, "XX"): false, countryBody(t, "T1"): false,
		countryBody(t, "Mars"): true, countryBody(t, "123"): true, countryBody(t, strings.Repeat("Ω", 60)): true,
	} {
		country, status, logs := createEpisodeWithCountry(t, backend, body)
		if status != http.StatusCreated || country != "" {
			t.Errorf("body %s gave status %d country %q, want 201 and no country", body, status, country)
		}
		if got := strings.Contains(logs, `"event":"chalk_sfu.country_hint_unrecognized"`); got != wantWarning {
			t.Errorf("body %s warning = %v, want %v: %s", body, got, wantWarning, logs)
		}
		if wantWarning && !strings.Contains(logs, `"tenant_id":"11111111-1111-4111-8111-111111111111"`) {
			t.Errorf("body %s warning lacks the tenant: %s", body, logs)
		}
	}
}

func TestSafeCountryHintKeepsLogLinesShortAndASCII(t *testing.T) {
	if got := safeCountryHint("Mars\n\x00" + strings.Repeat("é", 40)); got != "Mars??"+strings.Repeat("?", 26) {
		t.Fatalf("safeCountryHint = %q", got)
	}
	if got := safeCountryHint("Atlantis"); got != "Atlantis" {
		t.Fatalf("safeCountryHint = %q", got)
	}
}

// Every country in the table has distinct codes and every name maps back to the line it came from, so a
// typo in the table cannot silently send one country's classes to another's region.
func TestCountryHintTableIsConsistent(t *testing.T) {
	seen := map[string]string{}
	for line := range strings.Lines(countryNames) {
		fields := strings.SplitN(strings.TrimSpace(line), " ", 3)
		if len(fields) < 3 {
			continue
		}
		if len(fields[0]) != 2 || len(fields[1]) != 3 {
			t.Errorf("malformed line %q", line)
		}
		keys := append([]string{fields[0], fields[1]}, strings.Split(fields[2], "|")...)
		for _, key := range keys {
			if previous, ok := seen[countryKey(key)]; ok && previous != fields[0] {
				t.Errorf("%q names both %s and %s", key, previous, fields[0])
			}
			seen[countryKey(key)] = fields[0]
			if got, _ := normalizeCountryHint(key); got != fields[0] {
				t.Errorf("%q normalized to %q, want %q", key, got, fields[0])
			}
		}
	}
	if len(seen) < 249*2 {
		t.Errorf("table holds %d keys, want every ISO country", len(seen))
	}
}
