package tests

import (
	"testing"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// The API sizes a placement from /readyz's episodePackets table, so the table must be what the node
// actually charges: a hold of n Participants raises reservedPackets by entry n-1, and entry 0 is
// the first join's newEpisodePackets.
func TestReadinessEpisodePacketsIsWhatAHoldCharges(t *testing.T) {
	svc := startService(t, newAuthority(t, "chalk test CA"))
	_, before := svc.ready(t)
	if len(before.EpisodePackets) < 4 || before.EpisodePackets[0] != before.NewEpisodePackets {
		t.Fatalf("episodePackets %v, newEpisodePackets %d: want a table that starts at the first join", before.EpisodePackets, before.NewEpisodePackets)
	}
	for i := 1; i < len(before.EpisodePackets); i++ {
		if before.EpisodePackets[i] < before.EpisodePackets[i-1] {
			t.Fatalf("episodePackets %v shrinks at %d Participants", before.EpisodePackets, i+1)
		}
	}
	var reply protocol.ReserveEpisodeResponse
	svc.mustCall(t, protocol.RouteEpisodesReserve, protocol.ReserveEpisodeRequest{
		OperationID: "hold-four", TenantID: scopeA.TenantID, EpisodeID: scopeA.EpisodeID, Generation: 1,
		Shape: protocol.EpisodeShape{Participants: 4, CamerasPerParticipant: 1, ScreenShare: true}, TTLSeconds: 60,
	}, &reply)
	_, after := svc.ready(t)
	if got, want := after.ReservedPackets-before.ReservedPackets, before.EpisodePackets[3]; got != want || reply.ReservedPackets != want {
		t.Fatalf("a hold of 4 charged %d (reply %d), want episodePackets[3] = %d", got, reply.ReservedPackets, want)
	}
}
