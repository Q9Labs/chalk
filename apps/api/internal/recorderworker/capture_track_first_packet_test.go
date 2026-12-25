package recorderworker

import (
	"testing"

	"github.com/pion/rtp"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

// The network may swap the first packets of a track. Each keeps the time it was sent at, also the one from before the
// packet that came first, because two sounds at one moment overlap.
func TestAFirstPacketThatArrivesSecondKeepsItsPlace(t *testing.T) {
	for name, test := range map[string]struct {
		arrivalMS int64
		order     []uint16
		want      map[uint16]int64 // the stored time of each packet in ms
	}{
		"two are swapped":                   {arrivalMS: 5_000, order: []uint16{11, 10, 12, 13}, want: map[uint16]int64{10: 4_980, 11: 5_000, 12: 5_020, 13: 5_040}},
		"the first comes third":             {arrivalMS: 5_000, order: []uint16{11, 12, 10, 13}, want: map[uint16]int64{10: 4_980, 11: 5_000, 12: 5_020, 13: 5_040}},
		"no time is before the recording's": {arrivalMS: 10, order: []uint16{11, 10, 12}, want: map[uint16]int64{10: 0, 11: 10, 12: 30}},
	} {
		t.Run(name, func(t *testing.T) {
			clock := &captureTrackClock{}
			for _, sequence := range test.order {
				packet := &rtp.Packet{Header: rtp.Header{SequenceNumber: sequence, Timestamp: (uint32(sequence) - 11) * 960, SSRC: 1}}
				media, at, _ := clock.normalize(packet, captureplane.TrackKindAudio, test.arrivalMS, 0, false)
				if want := test.want[sequence]; media != want || int64(at) != want*48 {
					t.Errorf("packet %d is stored at %d ms (bound %d ms), want %d ms", sequence, at/48, media, want)
				}
			}
		})
	}
}
