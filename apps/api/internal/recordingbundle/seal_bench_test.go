package recordingbundle

import (
	"strings"
	"testing"
)

// BenchmarkClassBundleSealAndEncrypt builds, seals and encrypts one class's ten-second bundle: a 1 Mbps camera, a
// screen share and three microphones, the shape the capture worker records per class. B/op is what one bundle costs
// the worker's heap.
func BenchmarkClassBundleSealAndEncrypt(b *testing.B) {
	type track struct {
		identity TrackIdentity
		perSec   int
		bytes    int
	}
	tracks := []track{
		{TrackIdentity{TrackID: "camera", Epoch: 1, MID: "0", Codec: "vp8", Layer: "high"}, 163, 1150},
		{TrackIdentity{TrackID: "screen", Epoch: 1, MID: "1", Codec: "vp8", Layer: "high"}, 210, 160},
	}
	for mic := range 3 {
		tracks = append(tracks, track{TrackIdentity{TrackID: "mic" + string(rune('0'+mic)), Epoch: 1, MID: string(rune('2' + mic)), Codec: "opus", Layer: "audio"}, 50, 80})
	}
	payload := make([]byte, 1150)
	key := make([]byte, 32)
	encryption := EncryptionContext{Environment: "test", TenantID: "tenant", EpisodeID: "episode", RecordingID: "recording", JobID: "job", BundleSchema: Version, KeyHandle: "key"}
	b.ReportAllocs()
	for b.Loop() {
		assembler, err := NewAssembler(AssemblerConfig{RecordingID: "recording", CaptureEpoch: 1, Sequence: 1, RecorderEnvelopeDigest: strings.Repeat("a", 64), Encryption: encryption, AllocationVersion: 1})
		if err != nil {
			b.Fatal(err)
		}
		for _, track := range tracks {
			for index := range track.perSec * 10 {
				mono := int64(index * 1000 / track.perSec)
				sequence := uint16(index)
				if err := assembler.AddPacket(MediaPacket{Track: track.identity, Packet: RTPPacket{SequenceNumber: sequence, ExtendedSequenceNumber: uint64(sequence), Timestamp: uint32(index * 90), SSRC: 7, PayloadType: 96, Payload: payload[:track.bytes]}, MonotonicMilliseconds: mono, MediaMilliseconds: mono}); err != nil {
					b.Fatal(err)
				}
			}
		}
		if err := assembler.Close(CloseReasonExplicit, 10_000, 10_000); err != nil {
			b.Fatal(err)
		}
		sealed, err := assembler.Seal()
		if err != nil {
			b.Fatal(err)
		}
		if _, err := EncryptSealed(key, sealed); err != nil {
			b.Fatal(err)
		}
		ClearSealedBundle(&sealed)
	}
}
