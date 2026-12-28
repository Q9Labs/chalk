package recorderworker

import (
	"cmp"
	"math/rand/v2"
	"slices"
	"testing"
	"time"

	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

const (
	randomCalls      = 3_000
	randomCallLength = int64(30_000)
)

// randomPacket is one packet of a random call, or a sender report.
type randomPacket struct {
	sequence            uint16
	timestamp           uint32
	sentMS, arrivalMS   int64
	order               int64 // packets arrive in this order
	lastsMS             int64
	level               uint8
	payload             []byte
	report              bool
	placedAt            uint32
	delivered, recorded bool
}

// randomPackets makes everything one sender sends in a call. Its clock stops and
// jumps ahead, the network holds, loses and reorders packets, and a microphone
// changes the length of its packets and pauses with and without packets. The
// first packets arrive out of order only when they arrive some time into the
// recording, because no packet is stored before its start. A clock that jumps
// back is not here. The recorder stores it as it is, and the decoder goes on in
// place (recordingdecode).
func randomPackets(random *rand.Rand, kind captureplane.TrackKind) []*randomPacket {
	var packets []*randomPacket
	rate := captureClockRate(kind)
	span := func(from, to int64) int64 { return from + random.Int64N(to-from) }
	sequence, sentMS, mediaMS, heldUntil, phaseEnds := uint16(random.Uint32()), int64(0), span(0, 1<<30), int64(0), int64(0)
	sinceNTP := span(0, 10_000)
	lasts, level, apart, loss, reorder := int64(20), uint8(30), int64(20), random.Float64()*0.02, random.Float64()*0.02
	if random.IntN(2) == 0 {
		heldUntil = span(300, 5_000)
	}
	reportAt := int64(0)
	for sentMS < randomCallLength {
		if sentMS >= phaseEnds {
			phaseEnds = sentMS + span(100, 3_000)
			lasts = []int64{10, 20, 40, 60}[random.IntN(4)]
			level, apart = 30, lasts
			switch random.IntN(3) {
			case 0:
				level = 90
			case 1:
				level, apart = 90, max(lasts, span(100, 500)/10*10)
			}
			switch random.IntN(8) {
			case 0: // the clock stops with the packets
				sentMS += span(100, 3_000)
			case 1: // the clock jumps ahead
				mediaMS += span(100, 3_000)
			case 2: // nothing is sent, and the clock goes on
				gap := span(100, 3_000)
				sentMS, mediaMS = sentMS+gap, mediaMS+gap
			case 3: // the network holds everything
				heldUntil = sentMS + span(100, 5_000)
			}
			if kind == captureplane.TrackKindVideo {
				lasts, apart = 0, span(15, 70)
			}
		}
		arrivalMS := max(sentMS, heldUntil)
		if sentMS >= reportAt {
			reportAt = sentMS + 1_000
			packets = append(packets, &randomPacket{report: true, timestamp: uint32(mediaMS * rate / 1000), sentMS: sentMS + sinceNTP, arrivalMS: arrivalMS, order: int64(len(packets))})
		}
		pieces := 1
		if kind == captureplane.TrackKindVideo {
			pieces += random.IntN(3)
		}
		for range pieces {
			late := reorder
			if len(packets) <= 10 && heldUntil > 0 {
				late = 0.2
			} else if len(packets) <= 10 {
				late = 0
			}
			sequence++
			packet := &randomPacket{
				sequence: sequence, timestamp: uint32(mediaMS * rate / 1000), sentMS: sentMS, arrivalMS: arrivalMS, order: int64(len(packets)),
				lastsMS: lasts, level: level, payload: []byte{map[int64]byte{10: 0x40, 20: 0x48, 40: 0x50, 60: 0x58}[lasts], 1, 2}, delivered: random.Float64() >= loss,
			}
			if random.Float64() < late {
				packet.order += span(1, 20)
			}
			packets = append(packets, packet)
		}
		sentMS, mediaMS = sentMS+apart, mediaMS+apart
	}
	return packets
}

// placeRandom gives the packets to one clock in the order they arrive.
func placeRandom(packets []*randomPacket, kind captureplane.TrackKind) {
	epoch := time.Unix(1_800_000_000, 0)
	clock, arrivalMS := &captureTrackClock{}, int64(0)
	for _, packet := range slices.SortedStableFunc(slices.Values(packets), func(left, right *randomPacket) int { return cmp.Compare(left.order, right.order) }) {
		arrivalMS = max(arrivalMS, packet.arrivalMS)
		switch {
		case packet.report:
			clock.observeSenderReport(&rtcp.SenderReport{SSRC: 1, NTPTime: captureNTPTime(epoch.Add(time.Duration(packet.sentMS) * time.Millisecond)), RTPTime: packet.timestamp}, kind)
		case packet.delivered:
			_, packet.placedAt, packet.recorded = clock.normalize(&rtp.Packet{Header: rtp.Header{SequenceNumber: packet.sequence, Timestamp: packet.timestamp, SSRC: 1}, Payload: packet.payload}, kind, arrivalMS, packet.level, true)
		}
	}
}

// The decoder leaves out a sound that starts before the one before it ends, and
// shows a picture late that comes before the one ahead of it. No call here may
// cost a sound or a picture that way.
func TestARandomCallIsAlwaysStoredInOrder(t *testing.T) {
	for _, kind := range []captureplane.TrackKind{captureplane.TrackKindAudio, captureplane.TrackKindVideo} {
		t.Run(string(kind), func(t *testing.T) {
			t.Parallel()
			rate := captureClockRate(kind)
			for seed := range uint64(randomCalls) {
				packets := randomPackets(rand.New(rand.NewPCG(seed, 27)), kind)
				placeRandom(packets, kind)
				var before *randomPacket
				for _, packet := range packets {
					if !packet.recorded {
						continue
					}
					if before != nil && int64(int32(packet.placedAt-before.placedAt)) < before.lastsMS*rate/1000 {
						t.Fatalf("seed %d: the packet sent at %d ms is stored at %d ms, and the one before it at %d ms for %d ms",
							seed, packet.sentMS, int64(packet.placedAt)*1000/rate, int64(before.placedAt)*1000/rate, before.lastsMS)
					}
					before = packet
				}
			}
		})
	}
}
