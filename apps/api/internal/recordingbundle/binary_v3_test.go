package recordingbundle

import (
	"strings"
	"testing"
)

func TestBinaryV3PreservesAudioLevel(t *testing.T) {
	track := TrackIdentity{TrackID: "track", Epoch: 1, MID: "0", Codec: "opus", Layer: "microphone"}
	bundle := Bundle{
		Version: VersionV3,
		Manifest: Manifest{
			Version: VersionV3, RecordingID: "recording", CaptureEpoch: 1, Sequence: 1,
			RecorderEnvelopeDigest: strings.Repeat("42", 32), AllocationVersion: 1,
			MonotonicRange: TimeRange{StartMilliseconds: 0, EndMilliseconds: 60},
			MediaRange:     TimeRange{StartMilliseconds: 0, EndMilliseconds: 60},
			CloseReason:    CloseReasonFinalStop,
			Encryption: EncryptionContext{
				Environment: "test", TenantID: "tenant", EpisodeID: "episode", RecordingID: "recording", JobID: "job", BundleSchema: VersionV3,
			},
		},
		Fragments: []RTPFragment{{Track: track, Packets: []RTPPacket{
			{SequenceNumber: 1, ExtendedSequenceNumber: 1, Timestamp: 0, SSRC: 10, PayloadType: 111, Payload: []byte{1}, HasAudioLevel: true, AudioLevel: 0},
			{SequenceNumber: 2, ExtendedSequenceNumber: 2, Timestamp: 960, SSRC: 10, PayloadType: 111, Payload: []byte{2}, HasAudioLevel: true, AudioLevel: 0x80 | 45},
			{SequenceNumber: 3, ExtendedSequenceNumber: 3, Timestamp: 1920, SSRC: 10, PayloadType: 111, Payload: []byte{3}},
		}}},
		TrackTimeline: []TrackTimelineEvent{}, LayoutTimeline: []LayoutTimelineEvent{}, Gaps: []Gap{},
	}
	encoded, err := Encode(bundle)
	if err != nil {
		t.Fatalf("encode v3: %v", err)
	}
	if string(encoded[:4]) != binaryBundleMagicV3 {
		t.Fatalf("magic = %q, want CBN3", encoded[:4])
	}
	decoded, err := Decode(encoded)
	if err != nil {
		t.Fatalf("decode v3: %v", err)
	}
	packets := decoded.Fragments[0].Packets
	if !packets[0].HasAudioLevel || packets[0].AudioLevel != 0 || !packets[1].HasAudioLevel || packets[1].AudioLevel != 0x80|45 || packets[2].HasAudioLevel {
		t.Fatalf("audio levels did not round-trip: %+v", packets)
	}
}

func TestBinaryV2RejectsAudioLevel(t *testing.T) {
	bundle := Bundle{Version: Version, Manifest: Manifest{
		Version: Version, RecordingID: "recording", CaptureEpoch: 1, Sequence: 1,
		RecorderEnvelopeDigest: strings.Repeat("42", 32), AllocationVersion: 1,
		MonotonicRange: TimeRange{StartMilliseconds: 0, EndMilliseconds: 20}, MediaRange: TimeRange{StartMilliseconds: 0, EndMilliseconds: 20},
		CloseReason: CloseReasonFinalStop,
		Encryption:  EncryptionContext{Environment: "test", TenantID: "tenant", EpisodeID: "episode", RecordingID: "recording", JobID: "job", BundleSchema: Version},
	}}
	bundle.Fragments = []RTPFragment{{Track: TrackIdentity{TrackID: "track", Epoch: 1, MID: "0", Codec: "opus", Layer: "microphone"}, Packets: []RTPPacket{{SequenceNumber: 1, ExtendedSequenceNumber: 1, Payload: []byte{1}, HasAudioLevel: true}}}}
	if _, err := normalizeBundle(bundle); err == nil || !strings.Contains(err.Error(), "recording_bundle.v3") {
		t.Fatalf("v2 audio-level error = %v", err)
	}
}
