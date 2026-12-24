package recorderworker

import (
	"math/rand/v2"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
)

// The stored recording is the synthetic form of what cost two classes their transcript in December 2026. The input for
// the transcript must be made, and must have all the speech but the packet whose time was already filled.
func TestATranscriptIsMadeOfAMicrophoneWhoseTimeGoesBack(t *testing.T) {
	shift := func(packets []OpusTranscriptPacket, from int, milliseconds int64) []OpusTranscriptPacket {
		for i := range packets[from:] {
			packet := &packets[from+i]
			packet.RecordingRelativeMilliseconds += milliseconds
			packet.RTP.Timestamp = uint32(packet.RecordingRelativeMilliseconds * 48)
		}
		return packets
	}
	for name, test := range map[string]struct {
		packets    []OpusTranscriptPacket
		start, end int64
	}{
		"the first two packets were swapped": {packets: shift(opusTranscriptTestPackets(opusTranscriptSpeechSection(0, 3_000)), 1, -20), start: 0, end: 2_980},
		"the clock jumps back 500 ms":        {packets: shift(opusTranscriptTestPackets(opusTranscriptSpeechSection(0, 3_000)), 40, -500), start: 0, end: 2_500},
	} {
		t.Run(name, func(t *testing.T) {
			fixture := newMicrophoneTranscriptionFixture(t, 4_000, recordingbundle.VersionV3, test.packets)
			factory, err := NewTranscriptionAttemptFactory(ProductionRenderAttemptConfig{Control: fixture.fake, WorkRoot: t.TempDir(), Environment: "test"})
			if err != nil {
				t.Fatal(err)
			}
			if err := fixture.run(t, factory); err != nil {
				t.Fatalf("the transcript was refused: %v", err)
			}
			commit := fixture.fake.commit
			if commit == nil || commit.TranscriptionSource == nil || len(commit.TranscriptionSource.Chunks) != 1 {
				t.Fatalf("committed %+v, want one transcription chunk", commit)
			}
			if chunk := commit.TranscriptionSource.Chunks[0]; chunk.StartMillis != test.start || chunk.EndMillis != test.end {
				t.Errorf("the chunk is from %d to %d ms, want %d to %d ms", chunk.StartMillis, chunk.EndMillis, test.start, test.end)
			}
		})
	}
}

// A microphone's stored times may have any order. The transcript's input is made all the same: no error, no two sounds
// at one time, and every packet that starts after the sound before it is in the count of those kept.
func TestNoStoredTimesRefuseATranscript(t *testing.T) {
	for seed := range uint64(3_000) {
		random := rand.New(rand.NewPCG(seed, 27))
		wild, leveled, at := random.IntN(4) == 0, random.IntN(4) != 0, random.Int64N(20_000)
		var packets []OpusTranscriptPacket
		var reached int64
		regressed := 0
		for sequence := range 20 + random.IntN(300) {
			if random.IntN(50) == 0 {
				continue // lost
			}
			length := random.IntN(4)
			payload := []byte{[]byte{0x40, 0x48, 0x50, 0x58}[length], 1, 2}
			if random.IntN(50) == 0 {
				payload = nil
			} else if at < reached {
				regressed++
			} else {
				reached = at + []int64{10, 20, 40, 60}[length]
			}
			packets = append(packets, OpusTranscriptPacket{
				RTP:        recordingbundle.RTPPacket{SequenceNumber: uint16(sequence), ExtendedSequenceNumber: uint64(sequence), Timestamp: uint32(at * 48), SSRC: 1, Payload: payload},
				AudioLevel: uint8(random.IntN(128)), HasAudioLevel: leveled, RecordingRelativeMilliseconds: at,
			})
			switch kind := random.IntN(20); {
			case wild:
				at = random.Int64N(20_000)
			case kind == 0:
				at -= min(at, random.Int64N(3_000))
			case kind == 1:
				at += random.Int64N(3_000)
			case kind > 2: // 2 stands still
				at += 20
			}
		}
		for _, passthrough := range []bool{false, true} {
			batches, result, err := streamOpusTranscript(packets, passthrough)
			if err != nil {
				t.Fatalf("seed %d: the transcript was refused: %v", seed, err)
			}
			if result.Regressed != regressed {
				t.Fatalf("seed %d: %d packets were left out, want %d", seed, result.Regressed, regressed)
			}
			var end int64
			for _, batch := range batches {
				for _, span := range batch.Spans {
					start := batch.SourceStartMillis*48 + span.SourceStartOpusTicks
					if start < end {
						t.Fatalf("seed %d: a sound at tick %d starts before the one before it ends at %d", seed, start, end)
					}
					end = batch.SourceStartMillis*48 + span.SourceEndOpusTicks
				}
			}
		}
	}
}
