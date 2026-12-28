package recordingdecode

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/hex"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
	"github.com/q9labs/chalk/apps/api/internal/recordingpresentation"
)

// segmentCountingRunner runs ffmpeg and counts the Opus segments it decodes.
type segmentCountingRunner struct{ segments atomic.Int64 }

func (r *segmentCountingRunner) Run(ctx context.Context, name string, args ...string) ([]byte, error) {
	if slices.ContainsFunc(args, func(arg string) bool { return strings.HasSuffix(arg, ".ogg") }) {
		r.segments.Add(1)
	}
	return execCommandRunner{}.Run(ctx, name, args...)
}

// TestDecodeBridgesOpusDTXSilence decodes a microphone that speaks for a second, sends
// Opus DTX keep-alives (a TOC byte every 400 ms) for two seconds, and speaks again. The
// keep-alives carry consecutive sequence numbers, so nothing was lost: the silence must
// decode in the same segment, with no discontinuity, and the second phrase must land at
// its own timestamp.
func TestDecodeBridgesOpusDTXSilence(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg is required to decode Opus")
	}
	var packets []recordingbundle.RTPPacket
	add := func(ms int, payload []byte) {
		sequence := uint16(len(packets) + 1)
		packets = append(packets, recordingbundle.RTPPacket{SequenceNumber: sequence, ExtendedSequenceNumber: uint64(sequence), Timestamp: uint32(ms * 48), SSRC: 1, Payload: payload})
	}
	tone := dtxTestTone(t)
	for ms := 0; ms < 1000; ms += 20 {
		add(ms, tone)
	}
	for ms := 1000; ms < 3000; ms += 400 {
		add(ms, tone[:1])
	}
	for ms := 3000; ms < 4000; ms += 20 {
		add(ms, tone)
	}
	request, runner := dtxRequest(t, 4000, packets)
	result, err := Write(t.Context(), request)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Index.Discontinuities) != 0 {
		t.Fatalf("DTX silence was reported as discontinuities: %+v", result.Index.Discontinuities)
	}
	if segments := runner.segments.Load(); segments != 1 {
		t.Fatalf("decoded %d Opus segments, want 1 across the DTX silence", segments)
	}
	if len(result.Index.Sources) != 1 || result.Index.Sources[0].StartMS != 0 || result.Index.Sources[0].EndMS != 4000 {
		t.Fatalf("microphone source = %+v, want 0 to 4000 ms", result.Index.Sources)
	}
	samples := dtxWAVSamples(t, filepath.Join(request.OutputDirectory, result.Index.Sources[0].Path))
	quiet, loud := rms(samples, 2700, 2990), rms(samples, 3010, 3100)
	if loud == 0 || quiet > loud/100 {
		t.Fatalf("the second phrase is not at 3000 ms: RMS %.1f just before, %.1f just after", quiet, loud)
	}
}

// TestDecodeKeepsLongSourceGaps keeps a source gap longer than DTX ever leaves, such as
// a publisher the SFU paused, as its own segment and discontinuity.
func TestDecodeKeepsLongSourceGaps(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg is required to decode Opus")
	}
	var packets []recordingbundle.RTPPacket
	tone := dtxTestTone(t)
	for _, ms := range []int{0, 20, 40, 3000, 3020} {
		sequence := uint16(len(packets) + 1)
		packets = append(packets, recordingbundle.RTPPacket{SequenceNumber: sequence, ExtendedSequenceNumber: uint64(sequence), Timestamp: uint32(ms * 48), SSRC: 1, Payload: tone})
	}
	request, _ := dtxRequest(t, 3040, packets)
	result, err := Write(t.Context(), request)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Index.Discontinuities) != 1 || result.Index.Discontinuities[0].StartMS != 60 || result.Index.Discontinuities[0].EndMS != 3000 || result.Index.Discontinuities[0].Reason != "source_gap" {
		t.Fatalf("discontinuities = %+v, want one source_gap from 60 to 3000 ms", result.Index.Discontinuities)
	}
}

// dtxTestTone is a 20 ms 440 Hz tone encoded by libopus, not captured Participant media.
func dtxTestTone(t *testing.T) []byte {
	t.Helper()
	tone, err := hex.DecodeString("f8b4b075fc2308a278081b6e9db8771241e1f67d08572f20d1ec2249d97c177e4475503419538de3fdab45ee3ef6cba839f0c2b27f19c2f601c30239ce82699f55d8f07cf5794398f848c3d3294836ac28773608c748ee9510207e3ec01ce83dfc7784239bd1da4fba49a84cc00586e1ac176c")
	if err != nil {
		t.Fatal(err)
	}
	return tone
}

// dtxRequest is a recording of one microphone that sends packets over durationMS.
func dtxRequest(t *testing.T, durationMS int64, packets []recordingbundle.RTPPacket) (Request, *segmentCountingRunner) {
	t.Helper()
	return soundRequest(t, recordingpresentation.MediaKindMicrophone, durationMS, packets)
}

// soundRequest is a recording of one sound source that sends packets over durationMS.
func soundRequest(t *testing.T, kind recordingpresentation.MediaKind, durationMS int64, packets []recordingbundle.RTPPacket) (Request, *segmentCountingRunner) {
	t.Helper()
	const tenant = "00000000-0000-4000-8000-000000000009"
	const job = "00000000-0000-4000-8000-000000000008"
	const keyHandle = "00000000-0000-4000-8000-000000000007"
	timeline := decodePresentationFixture(t)
	timeline.Clock.DurationMillis = durationMS
	timeline.Events = []recordingpresentation.Event{}
	track := recordingbundle.TrackIdentity{TrackID: "microphone", Epoch: 1, MID: "0", Codec: "opus", Layer: "auto"}
	source := recordingpresentation.MediaSource{ParticipantID: timeline.Initial.Participants[0].ID,
		ParticipantGeneration: 1, Kind: kind, TrackID: track.TrackID, Epoch: 1}
	id, err := recordingpresentation.SourceID(recordingpresentation.MediaSourceIdentity{RecordingID: timeline.RecordingID,
		ParticipantID: source.ParticipantID, ParticipantGeneration: source.ParticipantGeneration, Kind: source.Kind, TrackID: source.TrackID, Epoch: 1})
	if err != nil {
		t.Fatal(err)
	}
	source.SourceID = id
	timeline.Initial.Media = append(timeline.Initial.Media, source)

	root := t.TempDir()
	key := bytes.Repeat([]byte{0x42}, 32)
	digest := strings.Repeat("42", 32)
	bundle := recordingbundle.Bundle{
		Version: recordingbundle.Version, Manifest: recordingbundle.Manifest{
			Version: recordingbundle.Version, RecordingID: timeline.RecordingID, CaptureEpoch: 1, Sequence: 1,
			RecorderEnvelopeDigest: digest, AllocationVersion: 1, CloseReason: recordingbundle.CloseReasonFinalStop,
			MonotonicRange: recordingbundle.TimeRange{StartMilliseconds: max(0, durationMS-10_000), EndMilliseconds: durationMS},
			MediaRange:     recordingbundle.TimeRange{StartMilliseconds: max(0, durationMS-10_000), EndMilliseconds: durationMS},
			Encryption: recordingbundle.EncryptionContext{Environment: "test", TenantID: tenant,
				EpisodeID: timeline.EpisodeID, RecordingID: timeline.RecordingID, JobID: job, BundleSchema: recordingbundle.Version, KeyHandle: keyHandle},
		},
		Fragments: []recordingbundle.RTPFragment{{Track: track, Packets: packets}},
	}
	encoded, err := recordingbundle.Encrypt(key, bundle)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "1.bundle")
	if err := os.WriteFile(path, encoded, 0o600); err != nil {
		t.Fatal(err)
	}
	runner := &segmentCountingRunner{}
	return Request{RecordingID: timeline.RecordingID, EpisodeID: timeline.EpisodeID, TenantID: tenant, Environment: "test",
		OriginAuthorityID: timeline.Clock.OriginAuthorityID, CaptureEpoch: 1, DurationMS: durationMS, OutputDirectory: filepath.Join(root, "decoded"),
		Presentation: timeline, Runner: runner, Bundles: []BundleFile{{Path: path, ExpectedSHA256: recordingbundle.ObjectChecksumHex(encoded), Sequence: 1,
			CaptureEpoch: 1, CaptureJobID: job, RecorderEnvelopeDigest: digest, BundleSchema: recordingbundle.Version, KeyHandle: keyHandle}},
		DataKeys: []DataKey{{CaptureEpoch: 1, Plaintext: key}}}, runner
}

// dtxWAVSamples reads the 48 kHz mono samples of a microphone WAV.
func dtxWAVSamples(t *testing.T, path string) []int16 {
	t.Helper()
	wav, err := os.ReadFile(path)
	if err != nil || len(wav) < wavHeaderBytes {
		t.Fatalf("read microphone WAV: %d bytes, %v", len(wav), err)
	}
	samples := make([]int16, (len(wav)-wavHeaderBytes)/2)
	if err := binary.Read(bytes.NewReader(wav[wavHeaderBytes:]), binary.LittleEndian, samples); err != nil {
		t.Fatal(err)
	}
	return samples
}

// rms is the loudness of samples from fromMS to toMS.
func rms(samples []int16, fromMS, toMS int) float64 {
	var sum float64
	for _, sample := range samples[fromMS*48 : toMS*48] {
		sum += float64(sample) * float64(sample)
	}
	return math.Sqrt(sum / float64((toMS-fromMS)*48))
}
