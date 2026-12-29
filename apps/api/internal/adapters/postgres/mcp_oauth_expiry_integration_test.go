package postgres

import (
	"context"
	"net/http"
	"testing"
	"time"
)

func TestMCPOAuthCleanupDependsOnNoOtherTraffic(t *testing.T) {
	h := newOAuthHarness(t)
	const redirect = "https://claude.ai/api/mcp/auth_callback"
	rows := func(table, column, clientID string) (count int) {
		t.Helper()
		if err := h.pool.QueryRow(context.Background(), "select count(*) from "+table+" x join mcp_oauth_clients c on c.id = x."+column+" where c.client_id = $1", clientID).Scan(&count); err != nil {
			t.Fatal(err)
		}
		return count
	}
	document := func(name string) string {
		clientID := "https://claude.ai/oauth/" + name + "-" + h.tenantA.String()
		h.documents[clientID] = `{"client_id":"` + clientID + `","client_name":"Claude","redirect_uris":["` + redirect + `"]}`
		return clientID
	}

	// A document's client gets a row only from a request that is valid as a whole.
	invalid := document("invalid")
	query := h.authorizeQuery(invalid, redirect, newPKCE(), nil)
	query.Set("code_challenge_method", "plain")
	if response, _ := h.do(http.MethodGet, "/oauth/authorize?"+query.Encode(), nil, ""); response.StatusCode != http.StatusFound {
		t.Fatalf("invalid authorize = %d", response.StatusCode)
	}
	if rows("mcp_oauth_clients", "id", invalid) != 0 {
		t.Error("an invalid request stored its client")
	}

	abandoned, approved := document("abandoned"), document("approved")
	h.authorize(h.authorizeQuery(abandoned, redirect, newPKCE(), nil))
	tokens, _ := h.connect(approved, redirect, h.tenantA)
	grantRows := func(table string) (count int) {
		t.Helper()
		if err := h.pool.QueryRow(context.Background(), "select count(*) from "+table+" x join mcp_oauth_grants g on g.id = x.grant_id join mcp_oauth_clients c on c.id = g.client_id where c.client_id = $1", approved).Scan(&count); err != nil {
			t.Fatal(err)
		}
		return count
	}
	clean := func() {
		t.Helper()
		if _, err := h.oauth.DeleteExpired(context.Background()); err != nil {
			t.Fatal(err)
		}
	}

	h.clock.Advance(2 * time.Hour)
	clean()
	if got := rows("mcp_oauth_authorization_requests", "client_id", abandoned); got != 0 {
		t.Errorf("%d expired requests left", got)
	}
	if rows("mcp_oauth_clients", "id", abandoned) != 1 || grantRows("mcp_oauth_codes") != 1 || grantRows("mcp_oauth_tokens") != 2 {
		t.Error("a new client, or a code or token that still catches a replay, was deleted early")
	}

	h.clock.Advance(24 * time.Hour)
	clean()
	if rows("mcp_oauth_clients", "id", abandoned) != 0 || grantRows("mcp_oauth_codes") != 0 || grantRows("mcp_oauth_tokens") != 1 {
		t.Error("a day later the unused client, the code and the access token must be gone, and the refresh token still there")
	}
	if status, _ := h.refresh(approved, tokens.RefreshToken); status != http.StatusOK {
		t.Errorf("refresh after the cleanup = %d", status)
	}
}
