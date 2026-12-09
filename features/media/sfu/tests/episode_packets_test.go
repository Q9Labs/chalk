package tests

import (
	"testing"

	"github.com/q9labs/chalk/features/media/sfu/internal/config"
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

// A node whose ceiling cannot carry a class's mandatory media refuses that class whatever it has
// free, so its table ends before that size and the API never counts the node as a full fit for it.
// With 50 packets/s of audio and two 390 packets/s cameras, n Participants need 50·n² + 780·n:
// 14 need 20,720, which a 22,000 node carries, and 15 need 22,950, which it does not.
func TestReadinessEpisodePacketsEndsAtTheLargestClassTheNodeAdmits(t *testing.T) {
	svc := startService(t, newAuthority(t, "chalk test CA"), func(cfg *config.Config) {
		cfg.PacketBudget, cfg.EpisodePacketCeiling, cfg.CameraUplinkCost = 22000, 11520, 390
		cfg.MaxEpisodeParticipants, cfg.LargeCallParticipants = 16, 6
	})
	_, ready := svc.ready(t)
	if len(ready.EpisodePackets) != 14 {
		t.Fatalf("episodePackets %v has %d sizes, want 14", ready.EpisodePackets, len(ready.EpisodePackets))
	}
}
