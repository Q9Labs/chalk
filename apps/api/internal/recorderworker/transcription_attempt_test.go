package recorderworker

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/artifactpolicy"
	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/recordingpresentation"
	"github.com/q9labs/chalk/apps/api/internal/recordingrender"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type transcriptionAttemptFixture struct {
	fake  *transcriptionAuthorityFake
	claim ClaimResult
}

// newTranscriptionAttemptFixture stores one participant microphone as two v3
// capture bundles. Speech runs from 1.0 s to 2.0 s and again from 4.5 s to
// 5.5 s, so the speech batch starts well after the Recording does.
func newTranscriptionAttemptFixture(t *testing.T) *transcriptionAttemptFixture {
	t.Helper()
	const durationMS = 8_000
	return newMicrophoneTranscriptionFixture(t, durationMS, recordingbundle.VersionV3, opusTranscriptTestPackets(
		opusTranscriptSilenceSection(0, 1_000),
		opusTranscriptSpeechSection(1_000, 2_000),
		opusTranscriptSilenceSection(2_000, 4_500),
		opusTranscriptSpeechSection(4_500, 5_500),
		opusTranscriptSilenceSection(5_500, durationMS),
	))
}

// newMicrophoneTranscriptionFixture stores the packets of one participant
// microphone as capture bundles of the given version, split in two when there
// is more than one packet.
func newMicrophoneTranscriptionFixture(t *testing.T, durationMS int64, version string, packets []OpusTranscriptPacket) *transcriptionAttemptFixture {
	t.Helper()
	ids := make([]utilities.ID, 9)
	for index := range ids {
		id, err := utilities.NewID()
		if err != nil {
			t.Fatal(err)
		}
		ids[index] = id
	}
	tenant, space, episode, recording, job, input, keyHandle, objectHandle, captureJob := ids[0], ids[1], ids[2], ids[3], ids[4], ids[5], ids[6], ids[7], ids[8]
	presentationJSON, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "contract", "schema", "fixtures", "recording-presentation-v1", "minimal-valid.json"))
	if err != nil {
		t.Fatal(err)
	}
	timeline, err := recordingpresentation.Decode(presentationJSON)
	if err != nil {
		t.Fatal(err)
	}
	timeline.RecordingID, timeline.EpisodeID, timeline.Clock.DurationMillis = recording.String(), episode.String(), durationMS
	timeline.Events = []recordingpresentation.Event{}
	track := recordingbundle.TrackIdentity{TrackID: "microphone", Epoch: 1, MID: "0", Codec: "opus", Layer: "auto"}
	source := recordingpresentation.MediaSource{ParticipantID: timeline.Initial.Participants[0].ID, ParticipantGeneration: 1, Kind: recordingpresentation.MediaKindMicrophone, TrackID: track.TrackID, Epoch: 1}
	if source.SourceID, err = recordingpresentation.SourceID(recordingpresentation.MediaSourceIdentity{RecordingID: timeline.RecordingID, ParticipantID: source.ParticipantID, ParticipantGeneration: 1, Kind: source.Kind, TrackID: source.TrackID, Epoch: 1}); err != nil {
		t.Fatal(err)
	}
	timeline.Initial.Media = append(timeline.Initial.Media, source)
	presentation, err := recordingpresentation.Encode(timeline)
	if err != nil {
		t.Fatal(err)
	}
	presentationSHA := sha256.Sum256(presentation)
	envelopeDigest := bytes.Repeat([]byte{0x42}, sha256.Size)
	key := bytes.Repeat([]byte{0x24}, 32)
	parts := [][]OpusTranscriptPacket{packets}
	if len(packets) > 1 {
		parts = [][]OpusTranscriptPacket{packets[:len(packets)/2], packets[len(packets)/2:]}
	}
	grant := recordingrender.DownloadGrant{Method: "GET", URL: "https://storage.test/object", ExpiresAt: time.Now().Add(time.Hour)}
	objects := map[string][]byte{"presentation.json": presentation}
	var capture []recordingrender.DownloadableCaptureObject
	for index, half := range parts {
		rtp := make([]recordingbundle.RTPPacket, 0, len(half))
		for _, packet := range half {
			value := packet.RTP
			if version == recordingbundle.VersionV3 {
				value.AudioLevel, value.HasAudioLevel = packet.AudioLevel, packet.HasAudioLevel
			}
			rtp = append(rtp, value)
		}
		// Capture closes the final bundle at the frozen end even when its last
		// packet runs past it.
		startMS, endMS := half[0].RecordingRelativeMilliseconds, min(half[len(half)-1].RecordingRelativeMilliseconds+20, durationMS)
		bundle := recordingbundle.Bundle{
			Version: version,
			Manifest: recordingbundle.Manifest{
				Version: version, RecordingID: recording.String(), CaptureEpoch: 1, Sequence: uint64(index + 1),
				RecorderEnvelopeDigest: hex.EncodeToString(envelopeDigest), AllocationVersion: 1, CloseReason: recordingbundle.CloseReasonExplicit,
				MonotonicRange: recordingbundle.TimeRange{StartMilliseconds: startMS, EndMilliseconds: endMS},
				MediaRange:     recordingbundle.TimeRange{StartMilliseconds: startMS, EndMilliseconds: endMS},
				Encryption: recordingbundle.EncryptionContext{Environment: "test", TenantID: tenant.String(), EpisodeID: episode.String(), RecordingID: recording.String(),
					JobID: captureJob.String(), BundleSchema: version, KeyHandle: keyHandle.String()},
			},
			Fragments: []recordingbundle.RTPFragment{{Track: track, Packets: rtp}},
		}
		encoded, err := recordingbundle.Encrypt(key, bundle)
		if err != nil {
			t.Fatal(err)
		}
		objectKey := "capture/" + strings.Repeat("b", index+1)
		objects[objectKey] = encoded
		checksum := sha256.Sum256(encoded)
		capture = append(capture, recordingrender.DownloadableCaptureObject{
			CaptureObject: recordingrender.CaptureObject{
				ObjectFacts:  recordingrender.ObjectFacts{ObjectKey: objectKey, ObjectVersion: "v1", ObjectETag: "etag", ContentType: "application/octet-stream", ByteSize: int64(len(encoded)), SHA256: checksum[:]},
				CaptureEpoch: 1, CaptureJobID: captureJob, KeyHandle: keyHandle, EnvelopeDigest: envelopeDigest, BundleSchema: version,
				SequenceNumber: int64(index + 1), MonotonicStartMillis: startMS, MonotonicEndMillis: endMS, MediaStartMillis: startMS, MediaEndMillis: endMS, Codec: "opus",
			},
			Download: grant,
		})
	}
	readyAt := time.Now().UTC().Add(-time.Minute).Truncate(time.Millisecond)
	readyText := readyAt.Format(time.RFC3339Nano)
	fake := &transcriptionAuthorityFake{
		t: t, objects: objects, reserved: map[utilities.ID]recordingrender.FinalizeObjectInput{}, keys: map[utilities.ID]string{},
		key: recordingrender.DataKey{KeyHandle: keyHandle, Plaintext: key, CaptureEpoch: 1},
		input: recordingrender.ResolvedInput{
			SchemaVersion: recordingrender.InputSchemaVersion, TranscriptionMode: artifactpolicy.TranscriptionAutomatic,
			TenantID: tenant, SpaceID: space, EpisodeID: episode, RecordingID: recording, CaptureEpoch: 1, CaptureReadyAt: readyAt, DurationMillis: durationMS,
			Capture:            capture,
			Presentation:       recordingrender.DownloadableObject{ObjectFacts: recordingrender.ObjectFacts{ObjectKey: "presentation.json", ContentType: "application/json", ByteSize: int64(len(presentation)), SHA256: presentationSHA[:]}, Download: grant},
			PresentationHandle: input, PresentationSchemaVersion: timeline.SchemaVersion, PresentationProfileVersion: "1", PresentationSHA256: presentationSHA[:],
		},
	}
	claim := ClaimResult{
		ClaimRequestID: input, EnvelopeDigest: envelopeDigest, LeaseToken: "lease", LeaseOwner: "api-transcription", LeaseExpiresAt: time.Now().Add(time.Hour),
		Envelope: recordingpipeline.RecorderJobEnvelope{
			TenantID: tenant.String(), SpaceID: space.String(), EpisodeID: episode.String(), RecordingID: recording.String(), JobID: job.String(),
			Kind: recordingpipeline.JobKindTranscription, AttemptCount: 1, FencingGeneration: 1, CaptureEpoch: 1,
			HardDeadline: time.Now().Add(time.Hour).UTC().Format(time.RFC3339Nano), CaptureReadyAt: &readyText,
			RenderInputHandle: input.String(), PresentationHandle: input.String(), PresentationSchemaVersion: timeline.SchemaVersion, PresentationProfileVersion: "1",
			PresentationSHA256: hex.EncodeToString(presentationSHA[:]), PresentationDurationMillis: durationMS, KeyHandle: keyHandle.String(), ObjectHandle: objectHandle.String(),
		},
	}
	return &transcriptionAttemptFixture{fake: fake, claim: claim}
}

func (f *transcriptionAttemptFixture) run(t *testing.T, factory *ProductionRenderAttemptFactory) error {
	t.Helper()
	attempt, err := factory.NewRenderAttempt(t.Context(), f.claim)
	if err != nil {
		return err
	}
	defer func() {
		if err := attempt.Close(); err != nil {
			t.Error(err)
		}
	}()
	return attempt.Run(t.Context())
}

// The in-process path prepares a v3 Recording without FFmpeg: every chunk it
// commits is Ogg Opus, the manifest's policy says so, and remapping a provider
// time through the chunk start and the Ogg's span map lands on the speech's
// Recording time.
func TestTranscriptionAttemptCommitsDirectOggSpeechChunks(t *testing.T) {
	fixture := newTranscriptionAttemptFixture(t)
	factory, err := NewTranscriptionAttemptFactory(ProductionRenderAttemptConfig{Control: fixture.fake, WorkRoot: t.TempDir(), Environment: "test"})
	if err != nil {
		t.Fatal(err)
	}
	if err := fixture.run(t, factory); err != nil {
		t.Fatalf("run transcription attempt: %v", err)
	}
	commit := fixture.fake.commit
	if commit == nil || commit.TranscriptionSource == nil || len(commit.TranscriptionSource.Chunks) != 1 {
		t.Fatalf("committed %+v, want one transcription chunk", commit)
	}
	chunk := commit.TranscriptionSource.Chunks[0]
	// 150 ms of context around the speech, widened to whole 20 ms packets.
	if chunk.StartMillis != 840 || chunk.EndMillis != 5_660 || chunk.SourceStartMillis != 0 || chunk.SourceEndMillis != 4_820 || chunk.Object.Object.ContentType != "audio/ogg" || chunk.Overlap {
		t.Fatalf("chunk = %+v", chunk)
	}
	audio := fixture.fake.objects[chunk.Object.Object.ObjectKey]
	if !bytes.HasPrefix(audio, []byte("OggS")) || int64(len(audio)) != chunk.Object.Object.ByteSize {
		t.Fatalf("chunk audio is not the committed Ogg: %d bytes", len(audio))
	}
	var manifest struct {
		ChunkPolicy struct {
			Codec      string `json:"codec"`
			SampleRate int    `json:"sample_rate_hz"`
		} `json:"chunk_policy"`
		Chunks []struct {
			StartMS int64 `json:"start_ms"`
			Storage struct {
				ContentType string `json:"content_type"`
			} `json:"storage"`
		} `json:"chunks"`
	}
	if err := json.Unmarshal(fixture.fake.objects[commit.TranscriptionSource.Manifest.Object.ObjectKey], &manifest); err != nil {
		t.Fatal(err)
	}
	if manifest.ChunkPolicy.Codec != "opus" || manifest.ChunkPolicy.SampleRate != 48_000 || len(manifest.Chunks) != 1 || manifest.Chunks[0].StartMS != 840 || manifest.Chunks[0].Storage.ContentType != "audio/ogg" {
		t.Fatalf("manifest = %+v", manifest)
	}
	// The second speech run, with its 160 ms of context, starts 1320 ms into the
	// packed audio. The span map returns it to 3.5 s after the chunk start.
	seconds, err := opusTranscriptSpanSeconds(t, audio, 1.32)
	if err != nil {
		t.Fatal(err)
	}
	if recordingMS := chunk.StartMillis + int64(seconds*1_000+0.5); recordingMS != 4_500-160 {
		t.Fatalf("remapped speech start = %d ms, want 4340 (4.5 s less its context)", recordingMS)
	}
	writeTranscriptionVerticalFixture(t, fixture, commit.TranscriptionSource, audio)
}

// A render worker of this release never runs transcription, so an older API
// that still hands it one sees the attempt fail and retried in-process.
func TestRenderAttemptFactoryRejectsTranscriptionJobs(t *testing.T) {
	fixture := newTranscriptionAttemptFixture(t)
	factory := &ProductionRenderAttemptFactory{config: ProductionRenderAttemptConfig{Control: fixture.fake, WorkRoot: t.TempDir(), Environment: "test", Now: time.Now}, kind: recordingpipeline.JobKindRender}
	if err := fixture.run(t, factory); !errors.Is(err, ErrInvalidProductionRenderAttempt) {
		t.Fatalf("render factory ran a transcription job: %v", err)
	}
	if fixture.fake.commit != nil || len(fixture.fake.reserved) != 0 {
		t.Fatal("rejected transcription attempt touched storage")
	}
}

// opusTranscriptSpanSeconds reads the span map the Ogg carries in its
// CHALK_SOURCE_SPANS tag, as the dispatcher does, and maps a packed time back.
func opusTranscriptSpanSeconds(t *testing.T, audio []byte, packedSeconds float64) (float64, error) {
	t.Helper()
	const prefix = "CHALK_SOURCE_SPANS="
	start := bytes.Index(audio, []byte(prefix))
	if start < 0 {
		return 0, errors.New("chunk Ogg has no source span tag")
	}
	var tag opusTranscriptSpanTag
	if err := json.NewDecoder(bytes.NewReader(audio[start+len(prefix):])).Decode(&tag); err != nil {
		return 0, err
	}
	spans := make([]OpusTranscriptSpan, 0, len(tag.Spans))
	for _, span := range tag.Spans {
		spans = append(spans, OpusTranscriptSpan{SourceStartOpusTicks: span[0], SourceEndOpusTicks: span[1], PackedStartOpusTicks: span[2]})
	}
	if len(spans) == 0 {
		return 0, errors.New("chunk Ogg has no source spans")
	}
	last := spans[len(spans)-1]
	duration := float64(last.PackedStartOpusTicks+last.SourceEndOpusTicks-last.SourceStartOpusTicks) / opusTranscriptClockRate
	return opusTranscriptSourceSeconds(OpusTranscriptBatch{Spans: spans, DurationSeconds: duration}, packedSeconds, opusTranscriptEdgeStart)
}

// writeTranscriptionVerticalFixture hands the committed chunk, its manifest
// and the chunk authority a worker claim carries for it (in the claim's wire
// shape) to the dispatcher's vertical test, which runs them through a mock MAI.
// The test adds the short-lived URLs and lease a claim mints.
func writeTranscriptionVerticalFixture(t *testing.T, fixture *transcriptionAttemptFixture, source *recordingrender.TranscriptionSource, audio []byte) {
	t.Helper()
	directory := os.Getenv("CHALK_OPUS_VERTICAL_DIR")
	if directory == "" {
		return
	}
	chunk := source.Chunks[0]
	input := fixture.fake.input
	assignment := map[string]any{
		"tenant_id": input.TenantID.String(), "recording_id": input.RecordingID.String(), "episode_id": input.EpisodeID.String(),
		"presentation_sha256": hex.EncodeToString(input.PresentationSHA256),
		"chunk": map[string]any{
			"chunk_id": chunk.ChunkID.String(), "chunk_index": chunk.Index, "generation": chunk.Generation,
			"episode_start_ms": chunk.StartMillis, "episode_end_ms": chunk.EndMillis, "source_start_ms": chunk.SourceStartMillis, "source_end_ms": chunk.SourceEndMillis,
			"source_identity": map[string]any{"kind": chunk.IdentityKind, "participant_ref": chunk.ParticipantRef, "participant_generation": chunk.ParticipantGeneration,
				"track_id": chunk.TrackID, "track_epoch": chunk.TrackEpoch},
			"source_track_class": chunk.TrackClass, "display_name_snapshot": chunk.DisplayNameSnapshot, "overlap": chunk.Overlap, "allocation_id": chunk.Object.AllocationID.String(),
			"input_object_key": chunk.Object.Object.ObjectKey, "object_version": chunk.Object.Object.ObjectVersion, "object_etag": chunk.Object.Object.ObjectETag,
			"input_size_bytes": chunk.Object.Object.ByteSize, "input_sha256": hex.EncodeToString(chunk.Object.Object.SHA256), "input_content_type": chunk.Object.Object.ContentType,
		},
	}
	files := map[string][]byte{"chunk.ogg": audio, "manifest.json": fixture.fake.objects[source.Manifest.Object.ObjectKey]}
	encoded, err := json.MarshalIndent(assignment, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	files["assignment.json"] = append(encoded, '\n')
	if err := os.MkdirAll(directory, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, value := range files {
		if err := os.WriteFile(filepath.Join(directory, name), value, 0o644); err != nil {
			t.Fatal(err)
		}
	}
}
