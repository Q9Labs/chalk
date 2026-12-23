package recordingdecode

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
	"github.com/q9labs/chalk/apps/api/internal/recordingpresentation"
)

type microphoneFixture struct {
	request Request
	track   recordingbundle.TrackIdentity
	loads   int
}

// microphoneFixtureRequest stores one v3 microphone track across bundles whose
// fragments are given in capture order. Packet n carries audio level n%128.
func microphoneFixtureRequest(t *testing.T, bundles ...[]uint64) *microphoneFixture {
	t.Helper()
	return microphoneFixtureAtEpochs(t, 1, []int64{1}, bundles...)
}

// microphoneFixtureAtEpochs stores the track under the recorder's epoch and presents it under each presented one.
func microphoneFixtureAtEpochs(t *testing.T, recorded uint64, presented []int64, bundles ...[]uint64) *microphoneFixture {
	t.Helper()
	const tenant = "00000000-0000-4000-8000-000000000009"
	const job = "00000000-0000-4000-8000-000000000008"
	const keyHandle = "00000000-0000-4000-8000-000000000007"
	const end = 600_000
	timeline := decodePresentationFixture(t)
	timeline.Clock.DurationMillis = end
	timeline.Events = []recordingpresentation.Event{}
	track := recordingbundle.TrackIdentity{TrackID: "microphone", Epoch: recorded, MID: "0", Codec: "opus", Layer: "auto"}
	for _, epoch := range presented {
		source := recordingpresentation.MediaSource{ParticipantID: timeline.Initial.Participants[0].ID, ParticipantGeneration: 1, Kind: recordingpresentation.MediaKindMicrophone, TrackID: track.TrackID, Epoch: epoch}
		id, err := recordingpresentation.SourceID(recordingpresentation.MediaSourceIdentity{RecordingID: timeline.RecordingID, ParticipantID: source.ParticipantID, ParticipantGeneration: 1, Kind: source.Kind, TrackID: source.TrackID, Epoch: epoch})
		if err != nil {
			t.Fatal(err)
		}
		source.SourceID = id
		timeline.Initial.Media = append(timeline.Initial.Media, source)
	}
	root := t.TempDir()
	key := bytes.Repeat([]byte{0x42}, 32)
	version := recordingbundle.VersionV3
	digest := strings.Repeat("42", 32)
	files := make([]BundleFile, 0, len(bundles))
	for index, sequences := range bundles {
		packets := make([]recordingbundle.RTPPacket, 0, len(sequences))
		for _, sequence := range sequences {
			packets = append(packets, recordingbundle.RTPPacket{
				SequenceNumber: uint16(sequence), ExtendedSequenceNumber: sequence, Timestamp: uint32(sequence * 960), SSRC: 1,
				Payload: []byte{0xf8, 0xff, 0xfe}, AudioLevel: uint8(sequence % 128), HasAudioLevel: true,
			})
		}
		sequence := uint64(index + 1)
		bundle := recordingbundle.Bundle{
			Version: version, Manifest: recordingbundle.Manifest{
				Version: version, RecordingID: timeline.RecordingID, CaptureEpoch: 1, Sequence: sequence,
				RecorderEnvelopeDigest: digest, AllocationVersion: 1, CloseReason: recordingbundle.CloseReasonExplicit,
				MonotonicRange: recordingbundle.TimeRange{StartMilliseconds: int64(index) * 10_000, EndMilliseconds: int64(index+1) * 10_000},
				MediaRange:     recordingbundle.TimeRange{StartMilliseconds: int64(index) * 10_000, EndMilliseconds: int64(index+1) * 10_000},
				Encryption: recordingbundle.EncryptionContext{Environment: "test", TenantID: tenant,
					EpisodeID: timeline.EpisodeID, RecordingID: timeline.RecordingID, JobID: job, BundleSchema: version, KeyHandle: keyHandle},
			},
			Fragments: []recordingbundle.RTPFragment{{Track: track, Packets: packets}},
		}
		encoded, err := recordingbundle.Encrypt(key, bundle)
		if err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(root, strings.Repeat("b", index+1))
		if err := os.WriteFile(path, encoded, 0o600); err != nil {
			t.Fatal(err)
		}
		files = append(files, BundleFile{Path: path, ExpectedSHA256: recordingbundle.ObjectChecksumHex(encoded), Sequence: sequence,
			CaptureEpoch: 1, CaptureJobID: job, RecorderEnvelopeDigest: digest, BundleSchema: version, KeyHandle: keyHandle})
	}
	return &microphoneFixture{track: track, request: Request{RecordingID: timeline.RecordingID, EpisodeID: timeline.EpisodeID, TenantID: tenant, Environment: "test",
		OriginAuthorityID: timeline.Clock.OriginAuthorityID, CaptureEpoch: 1, DurationMS: end,
		Presentation: timeline, Bundles: files, DataKeys: []DataKey{{CaptureEpoch: 1, Plaintext: key}}}}
}

func (f *microphoneFixture) stream(t *testing.T) ([]recordingbundle.RTPPacket, error) {
	t.Helper()
	var delivered []recordingbundle.RTPPacket
	opened := 0
	err := StreamMicrophones(t.Context(), MicrophoneRequest{
		Request: f.request,
		Load: func(_ context.Context, file BundleFile) ([]byte, error) {
			f.loads++
			return os.ReadFile(file.Path)
		},
		Open: func(source MicrophoneSource) (func(recordingbundle.RTPPacket) error, error) {
			opened++
			if source.Track != f.track || source.Presentation.Kind != recordingpresentation.MediaKindMicrophone {
				t.Fatalf("opened %+v", source)
			}
			return func(packet recordingbundle.RTPPacket) error {
				delivered = append(delivered, packet)
				return nil
			}, nil
		},
	})
	if err == nil && opened != 1 {
		t.Fatalf("opened %d microphone streams, want 1", opened)
	}
	return delivered, err
}

func TestStreamMicrophonesMergesLateAndRepeatedPacketsAcrossBundles(t *testing.T) {
	// Bundle 2 repeats packet 5 and carries packets 3 and 4, which capture
	// accepted late, after packet 5 sealed bundle 1.
	fixture := microphoneFixtureRequest(t, []uint64{1, 2, 5}, []uint64{3, 4, 5, 6, 7}, []uint64{8, 9})
	delivered, err := fixture.stream(t)
	if err != nil {
		t.Fatalf("stream microphones: %v", err)
	}
	if len(delivered) != 9 || fixture.loads != 3 {
		t.Fatalf("delivered %d packets from %d loads, want 9 from 3", len(delivered), fixture.loads)
	}
	for index, packet := range delivered {
		want := uint64(index + 1)
		if packet.ExtendedSequenceNumber != want || !packet.HasAudioLevel || packet.AudioLevel != uint8(want) {
			t.Fatalf("packet %d = seq %d level %d/%t, want seq %d level %d", index, packet.ExtendedSequenceNumber, packet.AudioLevel, packet.HasAudioLevel, want, want)
		}
	}
}

// Observed 21 December 2026: a microphone came on in plan revision 34 and revision 35 followed 81 ms later. The
// recorder reads only the newest plan, so it stamped the track 35 while the presentation says 34, and the transcript
// failed on every attempt. The source that covers a revision is the last one that started at or before it.
func TestStreamMicrophonesFindsTheSourceOfAPlanRevisionTheRecorderSkipped(t *testing.T) {
	fixture := microphoneFixtureAtEpochs(t, 35, []int64{12, 34, 40}, []uint64{1, 2}, []uint64{3})
	fixture.track.Epoch = 34
	delivered, err := fixture.stream(t)
	if err != nil {
		t.Fatalf("stream microphones: %v", err)
	}
	if len(delivered) != 3 {
		t.Fatalf("delivered %d packets, want 3", len(delivered))
	}
}

func TestStreamMicrophonesRejectsATrackNoSourceCovers(t *testing.T) {
	const nextCaptureEpoch = 1 << 32
	for name, epochs := range map[string]struct {
		recorded  uint64
		presented []int64
	}{
		"recorded before the source started": {5, []int64{7}},
		"recorded in a later capture epoch":  {nextCaptureEpoch | 5, []int64{3}},
	} {
		if _, err := microphoneFixtureAtEpochs(t, epochs.recorded, epochs.presented, []uint64{1}).stream(t); !errors.Is(err, ErrInvalidBundle) || !strings.Contains(err.Error(), "absent from presentation") {
			t.Errorf("%s: got %v, want the track rejected", name, err)
		}
	}
}

func TestStreamMicrophonesRejectsPacketBehindItsReorderWindow(t *testing.T) {
	newest := uint64(MicrophoneReorderWindow + 10)
	// Packet 3 is released once packet newest arrives, so packet 2 arriving
	// later could no longer be put back in order.
	fixture := microphoneFixtureRequest(t, []uint64{1, 3, newest}, []uint64{2})
	if _, err := fixture.stream(t); !errors.Is(err, ErrInvalidBundle) || !strings.Contains(err.Error(), "reorder window") {
		t.Fatalf("late packet error = %v, want reorder window rejection", err)
	}
}

func TestStreamMicrophonesNeedsLoaderAndSink(t *testing.T) {
	fixture := microphoneFixtureRequest(t, []uint64{1})
	if err := StreamMicrophones(t.Context(), MicrophoneRequest{Request: fixture.request}); !errors.Is(err, ErrInvalidRequest) {
		t.Fatalf("missing callbacks error = %v", err)
	}
}
