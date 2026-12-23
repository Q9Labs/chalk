package mediaplaneproviders

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/q9labs/chalk/features/media/sfu/protocol"

	"github.com/q9labs/chalk/apps/api/internal/adapters/chalksfu"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/spaces"
	"github.com/q9labs/chalk/apps/api/internal/tenants"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// callServer is one SFU node: a draining one refuses the sessions of an Episode it does not host, and one that retired
// the Episode calls every later join of it stale, as the real one does.
type callServer struct {
	name            string
	draining, hosts bool

	mu      sync.Mutex
	calls   []string
	retired bool
}

func (s *callServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	path := strings.TrimPrefix(r.URL.Path, protocol.Prefix)
	if r.Method == http.MethodPost {
		s.calls = append(s.calls, path)
	}
	var reply any
	switch refused := s.draining && !s.hosts; {
	case r.Method == http.MethodGet:
		reply = protocol.ReadyResponse{Protocol: protocol.WireProtocol, NodeIncarnation: s.name, PacketBudget: 1000, DrainState: protocol.DrainState{Draining: s.draining}}
		if s.draining {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
	case s.retired && r.URL.Path == protocol.RouteSessions:
		w.WriteHeader(http.StatusConflict)
		reply = map[string]any{"error": map[string]string{"code": protocol.CodeStaleGeneration}}
	case refused && (r.URL.Path == protocol.RouteSessions || r.URL.Path == protocol.RouteEpisodesReserve):
		w.WriteHeader(http.StatusServiceUnavailable)
		reply = map[string]any{"error": map[string]string{"code": protocol.CodeDraining}}
	case r.URL.Path == protocol.RouteSessions:
		reply = protocol.CreateSessionResponse{ConnectionID: fmt.Sprintf("%s-%d", s.name, len(s.calls)), NodeIncarnation: s.name}
	default:
		s.retired = s.retired || r.URL.Path == protocol.RouteEpisodesRetire
		reply = map[string]string{"nodeIncarnation": s.name}
	}
	_ = json.NewEncoder(w).Encode(reply)
}

func (s *callServer) count(route string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(slices.DeleteFunc(slices.Clone(s.calls), func(path string) bool { return protocol.Prefix+path != route }))
}

// class is the stored side of one live Episode.
type class struct {
	EpisodeRecovery
	mu      sync.Mutex
	binding mediaplane.Binding
}

func (c *class) GetEpisode(context.Context, utilities.ID, utilities.ID, utilities.ID) (episodes.Episode, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	snapshot, err := json.Marshal(map[string]any{"media_plane_binding": c.binding})
	return episodes.Episode{Status: episodes.EpisodeStatusActive, ConfigSnapshot: snapshot}, err
}

func (c *class) LiveParticipants(context.Context, utilities.ID, utilities.ID) (int, error) {
	return 1, nil
}

func (c *class) Binding(context.Context, utilities.ID, utilities.ID) (*mediaplane.Binding, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	stored := c.binding
	return &stored, nil
}

func (c *class) MoveBinding(_ context.Context, _, _ utilities.ID, from int64, next mediaplane.Binding) (mediaplane.Binding, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.binding.Generation != from {
		return c.binding, mediaplane.ErrBindingStale
	}
	c.binding = next
	return next, nil
}

func (c *class) SettleRetirementDebt(context.Context, mediaplane.RetirementDebt) error { return nil }

// startClass binds a live class to the first server and returns the way to find that server and the way to join there.
func startClass(t *testing.T, servers ...*callServer) (*class, func() func() (mediaplane.Join, error)) {
	t.Helper()
	settings := config.ChalkSFUConfig{Enabled: true, ApplicationID: "pool", ServerName: "example.com", RequestTimeout: 5 * time.Second}
	for _, server := range servers {
		listening := httptest.NewUnstartedServer(server)
		listening.TLS = &tls.Config{MinVersion: tls.VersionTLS13}
		listening.StartTLS()
		t.Cleanup(listening.Close)
		settings.Nodes = append(settings.Nodes, config.ChalkSFUNode{ID: server.name, ControlURL: listening.URL})
		pair := listening.TLS.Certificates[0]
		key, err := x509.MarshalPKCS8PrivateKey(pair.PrivateKey)
		if err != nil {
			t.Fatal(err)
		}
		settings.ClientCertFile, settings.ClientKeyFile = filepath.Join(t.TempDir(), "cert.pem"), filepath.Join(t.TempDir(), "key.pem")
		settings.CAFile = settings.ClientCertFile
		for path, block := range map[string]*pem.Block{
			settings.ClientCertFile: {Type: "CERTIFICATE", Bytes: pair.Certificate[0]},
			settings.ClientKeyFile:  {Type: "PRIVATE KEY", Bytes: key},
		} {
			if err := os.WriteFile(path, pem.EncodeToMemory(block), 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
	fleet, err := chalksfu.NewFleet(settings, nil)
	if err != nil {
		t.Fatal(err)
	}
	fleet.Probe(t.Context())
	binding, err := mediaplane.NewBinding(mediaplane.ProviderChalkSFU, mediaplane.BindingSourceDeploymentDefault, "pool")
	if err != nil {
		t.Fatal(err)
	}
	if binding, err = binding.Placed(mediaplane.Placement{Node: servers[0].name, Incarnation: servers[0].name, Reason: mediaplane.PlacementPrimary}); err != nil {
		t.Fatal(err)
	}
	live := &class{binding: binding}
	registry := NewRegistry(Config{ChalkSFU: fleet, Episodes: live, Recovery: live})
	return live, func() func() (mediaplane.Join, error) {
		service, err := registry.ResolveEpisode(t.Context(), tenants.Tenant{}, spaces.Space{}, utilities.ID{})
		if err != nil {
			t.Error(err)
			return func() (mediaplane.Join, error) { return mediaplane.Join{}, err }
		}
		return func() (mediaplane.Join, error) {
			return service.CreateJoin(t.Context(), mediaplane.CreateJoinInput{Provider: mediaplane.ProviderChalkSFU, Episode: mediaplane.Episode{Provider: mediaplane.ProviderChalkSFU, Ref: "class"}, ParticipantName: "someone", ParticipantPreset: "member"})
		}
	}
}

// A call server that waits for a restart takes no new classes, and a class everybody left is new to it. The people who
// come back must not find the class closed until the restart.
func TestAnEmptyClassOnADrainingServerIsPlacedAgain(t *testing.T) {
	old, other := &callServer{name: "sfu-a", draining: true}, &callServer{name: "sfu-b"}
	live, find := startClass(t, old, other)
	var together sync.WaitGroup
	for range 8 {
		together.Go(func() {
			joined, err := find()()
			if err != nil || !strings.HasPrefix(fmt.Sprint(joined.ClientPayload["connectionId"]), "sfu-b-") {
				t.Errorf("the class joined %v, %v, want a session on the other server", joined.ClientPayload["connectionId"], err)
			}
		})
	}
	together.Wait()
	if live.binding.Node != "sfu-b" || live.binding.Generation != 1 || other.count(protocol.RouteSessions) != 8 || old.count(protocol.RouteEpisodesRetire) != 1 {
		t.Fatalf("the class is at %+v with %d sessions there and %d retires here, want one move", live.binding, other.count(protocol.RouteSessions), old.count(protocol.RouteEpisodesRetire))
	}
}

// Somebody who was sent to the draining server just before another join moved the class follows it.
func TestAJoinThatLostTheRaceFollowsTheMovedClass(t *testing.T) {
	old, other := &callServer{name: "sfu-a", draining: true}, &callServer{name: "sfu-b"}
	live, find := startClass(t, old, other)
	late := find()
	if _, err := find()(); err != nil {
		t.Fatal(err)
	}
	if joined, err := late(); err != nil || joined.ClientPayload["connectionId"] != "sfu-b-3" || live.binding.Generation != 1 || other.count(protocol.RouteEpisodesReserve) != 1 {
		t.Fatalf("the late join answered %v, %v at %+v with %d holds, want the moved class", joined.ClientPayload["connectionId"], err, live.binding, other.count(protocol.RouteEpisodesReserve))
	}
}

func TestAClassInProgressStaysOnItsDrainingServer(t *testing.T) {
	old, other := &callServer{name: "sfu-a", draining: true, hosts: true}, &callServer{name: "sfu-b"}
	live, find := startClass(t, old, other)
	if joined, err := find()(); err != nil || joined.ClientPayload["connectionId"] != "sfu-a-1" || live.binding.Generation != 0 {
		t.Fatalf("the class joined %v, %v at %+v, want its own server", joined.ClientPayload["connectionId"], err, live.binding)
	}
}

// Without another server the caller is told to wait and ask again, because the server opens as soon as it has restarted.
func TestAnEmptyClassWaitsWhileEveryServerDrains(t *testing.T) {
	_, find := startClass(t, &callServer{name: "sfu-a", draining: true}, &callServer{name: "sfu-b", draining: true})
	_, err := find()()
	var wait *mediaplane.CapacityWaitError
	if !errors.As(err, &wait) || wait.RetryAfter <= 0 || !errors.Is(err, mediaplane.ErrRecoveryRefused) {
		t.Fatalf("joining answered %v, want a wait", err)
	}
}
