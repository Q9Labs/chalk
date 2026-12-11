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
// The node runs production's cost model (config.Load's defaults) on the 1 vCPU budget, with the
// Participant cap lifted so the table can end on mandatory media rather than on the cap: a hold of the
// table's last size is admitted and a hold of one more is refused.
func TestReadinessEpisodePacketsEndsAtTheLargestClassTheNodeAdmits(t *testing.T) {
	production, err := config.Load(func(key string) (string, bool) {
		switch key {
		case "SFU_TLS_CERT_FILE", "SFU_TLS_KEY_FILE", "SFU_CLIENT_CA_FILE", "SFU_CLIENT_IDENTITY":
			return "unused", true
		}
		return "", false
	})
	if err != nil {
		t.Fatal(err)
	}
	svc := startService(t, newAuthority(t, "chalk test CA"), func(cfg *config.Config) {
		cfg.PacketBudget, cfg.EpisodePacketCeiling, cfg.LargeCallParticipants = production.PacketBudget, production.EpisodePacketCeiling, production.LargeCallParticipants
		cfg.CameraUplinkCost, cfg.CamerasPerParticipant, cfg.VideoStreamCost = production.CameraUplinkCost, production.CamerasPerParticipant, production.VideoStreamCost
		cfg.AudioStreamCost, cfg.ScreenStreamCost, cfg.SmallTileStreamCost = production.AudioStreamCost, production.ScreenStreamCost, production.SmallTileStreamCost
		cfg.MaxEpisodeParticipants, cfg.MaxSessions = 64, 64
	})
	_, ready := svc.ready(t)
	largest := len(ready.EpisodePackets)
	if largest == 0 || largest >= 64 {
		t.Fatalf("episodePackets %v: want a table that ends on mandatory media below 64 Participants", ready.EpisodePackets)
	}
	hold := func(id string, participants int) int {
		status, _ := svc.call(t, protocol.RouteEpisodesReserve, protocol.ReserveEpisodeRequest{
			OperationID: id, TenantID: scopeA.TenantID, EpisodeID: id, Generation: 1,
			Shape: protocol.EpisodeShape{Participants: participants, CamerasPerParticipant: production.CamerasPerParticipant}, TTLSeconds: 60,
		}, &protocol.ReserveEpisodeResponse{})
		return status
	}
	if status := hold("largest", largest); status >= 300 {
		t.Fatalf("a hold of %d, the table's last size, got status %d", largest, status)
	}
	if status := hold("one-more", largest+1); status < 300 {
		t.Fatalf("a hold of %d, past the table, was admitted", largest+1)
	}
}

// /readyz splits what the node reserves: mandatoryPackets is the part the plan can never lower, so a
// held class's mandatory media counts in full and its camera downlinks do not, and actualPackets is
// what the node forwards, nothing on an idle node however much it reserves.
func TestReadinessSeparatesMandatoryFromReservedPackets(t *testing.T) {
	svc := startService(t, newAuthority(t, "chalk test CA"))
	svc.mustCall(t, protocol.RouteEpisodesReserve, protocol.ReserveEpisodeRequest{
		OperationID: "hold-four", TenantID: scopeA.TenantID, EpisodeID: scopeA.EpisodeID, Generation: 1,
		Shape: protocol.EpisodeShape{Participants: 4, CamerasPerParticipant: 1}, TTLSeconds: 60,
	}, &protocol.ReserveEpisodeResponse{})
	_, ready := svc.ready(t)
	// startService's costs: 16 microphone hops of 50 and four camera uplinks of 150.
	want := 16*50 + 4*150
	if ready.MandatoryPackets != want || ready.MandatoryPackets >= ready.ReservedPackets || ready.ActualPackets != 0 {
		t.Fatalf("mandatoryPackets %d, reservedPackets %d, actualPackets %d: want %d mandatory, below reserved, and nothing forwarded", ready.MandatoryPackets, ready.ReservedPackets, ready.ActualPackets, want)
	}
}
