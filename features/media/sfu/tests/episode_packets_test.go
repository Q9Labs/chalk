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

// A node that cannot carry a class's mandatory media refuses that class whatever it has free, so its
// table ends before that size and the API never counts the node as a full fit for it.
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
	// A class can grow past the table one join at a time on a quiet node. Recovering it restores
	// traffic the fleet already carried, so a recovery hold of that size, replacing the largest
	// class's hold, meets only the budget.
	allocation := int64(1)
	status, _ := svc.call(t, protocol.RouteEpisodesReserve, protocol.ReserveEpisodeRequest{
		OperationID: "recover-one-more", TenantID: scopeA.TenantID, EpisodeID: "largest", Generation: 1, AllocationGeneration: &allocation,
		Shape: protocol.EpisodeShape{Participants: largest + 1, CamerasPerParticipant: production.CamerasPerParticipant, ScreenShare: true}, TTLSeconds: 60,
	}, &protocol.ReserveEpisodeResponse{})
	if status >= 300 {
		t.Fatalf("recovering a class of %d, within the budget, got status %d", largest+1, status)
	}
}

// /readyz says what measured admission reads: a held class is charged its mandatory media (16
// microphone hops, four camera uplinks and one screen share at startService's costs), a join may take
// what the node forwards to admitPackets, nine tenths of the budget, and an idle node forwards nothing.
func TestReadinessReportsWhatMeasuredAdmissionReads(t *testing.T) {
	svc := startService(t, newAuthority(t, "chalk test CA"))
	svc.mustCall(t, protocol.RouteEpisodesReserve, protocol.ReserveEpisodeRequest{
		OperationID: "hold-four", TenantID: scopeA.TenantID, EpisodeID: scopeA.EpisodeID, Generation: 1,
		Shape: protocol.EpisodeShape{Participants: 4, CamerasPerParticipant: 1}, TTLSeconds: 60,
	}, &protocol.ReserveEpisodeResponse{})
	_, ready := svc.ready(t)
	if want := 16*50 + 4*150 + 4*(210+50); ready.ReservedPackets != want || ready.AdmitPackets != ready.PacketBudget*9/10 || ready.ActualPackets != 0 {
		t.Fatalf("reservedPackets %d, admitPackets %d of %d, actualPackets %d: want %d charged, nine tenths admitted and nothing forwarded", ready.ReservedPackets, ready.AdmitPackets, ready.PacketBudget, ready.ActualPackets, want)
	}
}

// Two replicas can reserve the same generation from different Participant counts. The smaller one
// keeps the Participants already held, so it must keep their capture bandwidth too.
func TestASmallerReserveOfTheSameGenerationKeepsTheCaptureBandwidth(t *testing.T) {
	svc := startService(t, newAuthority(t, "chalk test CA"))
	reserve := func(operation string, participants int) int {
		var reply protocol.ReserveEpisodeResponse
		svc.mustCall(t, protocol.RouteEpisodesReserve, protocol.ReserveEpisodeRequest{
			OperationID: operation, TenantID: scopeA.TenantID, EpisodeID: scopeA.EpisodeID, Generation: 1,
			Shape: protocol.EpisodeShape{Participants: participants, CamerasPerParticipant: 1, CaptureSlots: 1}, TTLSeconds: 60,
		}, &reply)
		return reply.ReservedPackets
	}
	if first, second := reserve("hold-six", 6), reserve("hold-two", 2); second != first {
		t.Fatalf("a smaller reserve of the same generation holds %d packets/s, the hold it replaces held %d", second, first)
	}
}
