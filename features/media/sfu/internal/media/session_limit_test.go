package media

import (
	"testing"

	"github.com/q9labs/chalk/features/media/sfu/internal/config"
)

// Every size's session limit sits above the most sessions its charges can seat, so a node of small
// classes fills by packets, where a running class may grow past the budget, and never by sessions,
// where the next person of a running class has nowhere to go. The shape with the most sessions for its
// charge is a class of two that two WebRTC recorders pull the microphones of. A session is also worth
// less of the budget than any class pays for one, which ReadyResponse.Taken needs.
func TestPacketsFillANodeBeforeSessionsDo(t *testing.T) {
	for size, want := range map[string]int{"s-1vcpu-1gb": 80, "s-2vcpu-2gb": 128} {
		cfg, err := config.Load(func(key string) (string, bool) {
			value, ok := map[string]string{
				"SFU_NODE_SIZE": size, "SFU_TLS_CERT_FILE": "c", "SFU_TLS_KEY_FILE": "k", "SFU_CLIENT_CA_FILE": "ca", "SFU_CLIENT_IDENTITY": "spiffe://chalk/test",
			}[key]
			return value, ok
		})
		if err != nil {
			t.Fatal(err)
		}
		if cfg.MaxSessions != want {
			t.Errorf("%s: %d sessions, want %d", size, cfg.MaxSessions, want)
		}
		n := &Node{cfg: cfg}
		most, shape := 0.0, [2]int{}
		for people := 1; people <= cfg.MaxEpisodeParticipants; people++ {
			for recorders := 0; recorders <= cfg.MaxCapturesPerEpisode; recorders++ {
				charge := n.episodeCharge(people) + recorders*people*cfg.AudioStreamCost
				if seated := growthShare * float64(cfg.PacketBudget*(people+recorders)) / float64(charge); seated > most {
					most, shape = seated, [2]int{people, recorders}
				}
				if share := cfg.PacketBudget / cfg.MaxSessions; share*(people+recorders) > charge {
					t.Errorf("%s: a class of %d with %d recorders pays %d, less than its %d sessions' share of the budget", size, people, recorders, charge, people+recorders)
				}
			}
		}
		if most > float64(cfg.MaxSessions) {
			t.Errorf("%s: classes of %d with %d recorders seat %.0f sessions, past the limit of %d", size, shape[0], shape[1], most, cfg.MaxSessions)
		}
	}
}
