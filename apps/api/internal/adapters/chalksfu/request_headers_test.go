package chalksfu

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// The node reads both facts from headers, which one deployed before this API ignores.
func TestTheNodeLearnsWhichRequestsMayReuseASessionAndWhoUsesIt(t *testing.T) {
	seen := map[string]http.Header{}
	node := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen[r.URL.Path] = r.Header.Clone()
		_, _ = w.Write([]byte(`{"connectionId":"boot-1.session","nodeIncarnation":"boot-1"}`))
	}))
	defer node.Close()
	adapter, err := newAdapter(config.ChalkSFUConfig{ApplicationID: "test", ServerName: "sfu", RequestTimeout: time.Second}, config.ChalkSFUNode{ID: "node-1", ControlURL: node.URL}, node.Client())
	if err != nil {
		t.Fatal(err)
	}
	scope := mediaplane.Scope{TenantID: "tenant", EpisodeID: "episode", ParticipantID: "student", Generation: 1}

	for _, reuse := range []bool{true, false} {
		if _, err := adapter.CreateJoin(t.Context(), mediaplane.CreateJoinInput{Provider: mediaplane.ProviderChalkSFU, Scope: scope, ReuseUnused: reuse}); err != nil {
			t.Fatal(err)
		}
		want := map[bool]string{true: "true", false: ""}[reuse]
		if got := seen[protocol.RouteSessions].Get(protocol.HeaderReuseUnused); got != want {
			t.Fatalf("create with ReuseUnused=%v sent %q, want %q", reuse, got, want)
		}
	}

	ctx := mediaplane.WithHandOut(t.Context(), "credential-1")
	if _, err := adapter.AddTracks(ctx, mediaplane.TracksRequest{ConnectionID: "boot-1.session", Scope: scope}); err != nil {
		t.Fatal(err)
	}
	if got := seen[protocol.SessionActionRoute("boot-1.session", protocol.ActionTracks)].Get(protocol.HeaderHandOut); got != "credential-1" {
		t.Fatalf("the page's request named credential %q, want credential-1", got)
	}
}

func TestAJoinSaysWhetherItsNodeHandsOutUnusedSessions(t *testing.T) {
	for answer, want := range map[string]bool{
		`{"connectionId":"boot-1.session","nodeIncarnation":"boot-1","handsOutUnused":true}`: true,
		`{"connectionId":"boot-1.session","nodeIncarnation":"boot-1"}`:                       false,
	} {
		node := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(answer)) }))
		defer node.Close()
		adapter, err := newAdapter(config.ChalkSFUConfig{ApplicationID: "test", ServerName: "sfu", RequestTimeout: time.Second}, config.ChalkSFUNode{ID: "node-1", ControlURL: node.URL}, node.Client())
		if err != nil {
			t.Fatal(err)
		}
		join, err := adapter.CreateJoin(t.Context(), mediaplane.CreateJoinInput{Provider: mediaplane.ProviderChalkSFU, Scope: mediaplane.Scope{TenantID: "tenant", EpisodeID: "episode", ParticipantID: "student", Generation: 1}, ReuseUnused: true})
		if err != nil {
			t.Fatal(err)
		}
		if join.HandsOutUnused != want {
			t.Fatalf("node answering %s gives HandsOutUnused=%v, want %v", answer, join.HandsOutUnused, want)
		}
	}
}
