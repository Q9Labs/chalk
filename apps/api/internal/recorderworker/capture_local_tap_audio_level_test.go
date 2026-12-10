package recorderworker

import (
	"bytes"
	"errors"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// TestLocalTapAudioLevelSurvivesIntoV3BundleAndOpusChunker proves the RFC 6464
// byte crosses the whole local capture path: tap media frame, LocalTapPeer,
// the capture writer's audio-level read, a sealed and encrypted
// recording_bundle.v3, and the direct Ogg/Opus chunker. The chunker output must
// match the chunker fed the original levelled packets; without the levels the
// quiet head and tail would be packed as speech.
func TestLocalTapAudioLevelSurvivesIntoV3BundleAndOpusChunker(t *testing.T) {
	input := opusTranscriptTestPackets(
		opusTranscriptSilenceSection(0, 500),
		opusTranscriptSpeechSection(500, 1_500),
		opusTranscriptSilenceSection(1_500, 2_000),
	)
	want, err := ChunkOpusTranscript(input)
	if err != nil || len(want) != 1 || want[0].SourceStartMillis == 0 {
		t.Fatalf("reference chunker batches=%d err=%v", len(want), err)
	}

	path, server := startLocalTapTestServer(t)
	peer, err := NewLocalTapPeer(LocalTapPeerConfig{SocketPath: path, TapID: 12, TenantID: "tenant", EpisodeID: "episode", Epoch: 5, QueuePackets: len(input) + 8})
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	pulled := captureplane.PulledCaptureTrack{
		CaptureTrack: captureplane.CaptureTrack{OwnerReference: "owner", TrackReference: "microphone", Source: captureplane.TrackSourceMicrophone,
			Kind: captureplane.TrackKindAudio, RequestedLayer: captureplane.TrackLayerAuto},
		MID: "0",
	}
	if err := peer.RegisterTracks([]captureplane.PulledCaptureTrack{pulled}); err != nil {
		t.Fatal(err)
	}
	waitLocalTapControl(t, server, protocol.CaptureTapFrameStart)
	writer := waitLocalTapWriter(t, server)
	begin, err := protocol.EncodeCaptureTapTrackBegin(protocol.CaptureTapTrackBegin{TapID: 12, StreamID: 3, Owner: "owner", Track: "microphone", Codec: protocol.CaptureTapCodecOpus,
		Source: protocol.CaptureTapSourceMicrophone, Kind: protocol.CaptureTapKindAudio, Layer: protocol.CaptureTapLayerAuto, PayloadType: 111, ClockRate: 48000, SSRC: 44})
	if err != nil {
		t.Fatal(err)
	}
	writer.EnqueueFrame(begin, true)
	track, err := peer.WaitForTrack(t.Context(), pulled.MID)
	if err != nil {
		t.Fatal(err)
	}
	for index, packet := range input {
		media := &protocol.CaptureTapMedia{TapID: 12, StreamID: 3, ExtendedSequence: uint64(index + 1), Timestamp: packet.RTP.Timestamp, SSRC: 44,
			ArrivalUnixNano: time.Now().UnixNano(), PayloadType: 111, Payload: packet.RTP.Payload,
			Flags: protocol.CaptureTapMediaHasAudioLevel, AudioLevel: packet.AudioLevel}
		if !writer.EnqueueMedia(media) {
			t.Fatalf("media %d dropped", index)
		}
	}
	if err := writer.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
		t.Fatal(err)
	}

	identity := recordingbundle.TrackIdentity{TrackID: "microphone", Epoch: 1, MID: "0", Codec: "opus", Layer: "auto"}
	sealed := assembleLocalTapV3Bundle(t, track, identity, input)
	key := bytes.Repeat([]byte{9}, 32)
	encrypted, err := recordingbundle.EncryptSealed(key, sealed)
	if err != nil {
		t.Fatal(err)
	}
	stored, err := recordingbundle.Decrypt(key, encrypted)
	if err != nil {
		t.Fatal(err)
	}
	for index, packet := range stored.Fragments[0].Packets {
		if !packet.HasAudioLevel || packet.AudioLevel != input[index].AudioLevel {
			t.Fatalf("stored packet %d level=%d present=%t, want %d", index, packet.AudioLevel, packet.HasAudioLevel, input[index].AudioLevel)
		}
	}
	var got []OpusTranscriptBatch
	builder := NewOpusTranscriptBundleSourceBuilder(identity, func(batch OpusTranscriptBatch) error {
		got = append(got, batch)
		return nil
	})
	if err := builder.AddBundle(stored); err != nil {
		t.Fatal(err)
	}
	if _, err := builder.Close(); err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].SourceStartMillis != want[0].SourceStartMillis || !bytes.Equal(got[0].Audio, want[0].Audio) || len(got[0].Spans) != len(want[0].Spans) || got[0].Spans[0] != want[0].Spans[0] {
		t.Fatalf("tap-captured chunker output differs from the levelled reference: batches=%d", len(got))
	}
}

// assembleLocalTapV3Bundle reads every packet from the tap track exactly as the
// capture writer does, including its RFC 6464 read, and seals a v3 bundle.
func assembleLocalTapV3Bundle(t *testing.T, track CaptureMediaTrack, identity recordingbundle.TrackIdentity, input []OpusTranscriptPacket) recordingbundle.SealedBundle {
	t.Helper()
	encryption := recordingbundle.EncryptionContext{Environment: "test", TenantID: "tenant", EpisodeID: "episode", RecordingID: "recording", JobID: "job", BundleSchema: recordingbundle.VersionV3, KeyHandle: "key"}
	assembler, err := recordingbundle.NewAssembler(recordingbundle.AssemblerConfig{RecordingID: "recording", CaptureEpoch: 5, Sequence: 1, RecorderEnvelopeDigest: strings.Repeat("a", 64), Encryption: encryption, AllocationVersion: 1, TargetDurationMilliseconds: 10_000})
	if err != nil {
		t.Fatal(err)
	}
	for index, want := range input {
		_ = track.SetReadDeadline(time.Now().Add(2 * time.Second))
		packet, _, err := track.ReadRTP()
		if err != nil {
			t.Fatalf("tap packet %d: %v", index, err)
		}
		level, hasLevel := capturePacketAudioLevel(track, packet)
		bundlePacket := recordingbundle.RTPPacket{SequenceNumber: packet.SequenceNumber, ExtendedSequenceNumber: uint64(packet.SequenceNumber), Timestamp: packet.Timestamp,
			SSRC: packet.SSRC, PayloadType: packet.PayloadType, Marker: packet.Marker, Payload: packet.Payload, AudioLevel: level, HasAudioLevel: hasLevel}
		at := want.RecordingRelativeMilliseconds
		if err := assembler.AddPacket(recordingbundle.MediaPacket{Track: identity, Packet: bundlePacket, MonotonicMilliseconds: at, MediaMilliseconds: at}); err != nil {
			t.Fatalf("assemble packet %d: %v", index, err)
		}
		releaseCaptureRTP(track, packet)
	}
	end := input[len(input)-1].RecordingRelativeMilliseconds + 20
	if err := assembler.Close(recordingbundle.CloseReasonFinalStop, end, end); err != nil {
		t.Fatal(err)
	}
	sealed, err := assembler.Seal()
	if err != nil {
		t.Fatal(err)
	}
	return sealed
}
