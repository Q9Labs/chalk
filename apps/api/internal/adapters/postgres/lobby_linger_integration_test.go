package postgres

import "testing"

// Guests knocked before the host arrived. The empty Episode used to end three minutes after it was created and take
// their lobby with it; a pending knock now keeps it open, for at most 30 minutes of emptiness.
func TestDeadlineCycleLobbyKeepsEmptyEpisodeOpen(t *testing.T) {
	f := newSchedulerFixture(t)
	lobby := f.episode(`now() + interval '24 hours'`, 0, false)
	f.exec(`update episodes set created_at = now() - interval '5 minutes' where id=$1`, lobby.episodeID.Bytes())
	f.knock(lobby)

	f.run()
	if got := f.operations(lobby, "tenant_end_episode"); got != 0 {
		t.Fatalf("empty Episode with a guest in the lobby got %d end operations, want 0", got)
	}

	// The knock lapses unanswered: the empty Episode ends as before.
	f.exec(`update sync_admission_requests set requested_at = now() - interval '6 minutes', expires_at = now() - interval '1 minute' where episode_id=$1`, lobby.episodeID.Bytes())
	f.run()
	if got := f.operations(lobby, "tenant_end_episode"); got != 1 {
		t.Fatalf("empty Episode whose knock lapsed got %d end operations, want 1", got)
	}

	// A lobby cannot hold an empty Episode open past the cap.
	abandoned := f.episode(`now() + interval '24 hours'`, 0, false)
	f.knock(abandoned)
	f.run()
	if got := f.operations(abandoned, "tenant_end_episode"); got != 1 {
		t.Fatalf("Episode empty for 58 minutes with a guest in the lobby got %d end operations, want 1", got)
	}
}

// knock adds a guest's pending admission request, as the lobby does before anyone has joined.
func (f schedulerFixture) knock(e schedulerEpisode) {
	f.t.Helper()
	requestID := accountTenantIntegrationID(f.t)
	f.exec(`insert into sync_admission_requests(tenant_id, space_id, episode_id, admission_request_id, request_key, request_fingerprint, participant_id, display_name, role, expires_at) values($1, $2, $3, $4, $5, $6, $7, 'Guest', 'collaborator', now() + interval '4 minutes')`,
		e.tenantID.Bytes(), e.spaceID.Bytes(), e.episodeID.Bytes(), requestID.Bytes(), "lobby-knock-"+requestID.String()[:8], make([]byte, 32), accountTenantIntegrationID(f.t).Bytes())
}
