package recorderworker

import (
	"fmt"

	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
)

// OpusTranscriptBundleSourceBuilder lazily turns ordered stored bundles for
// one microphone track into direct speech batches. It keeps only the chunker's
// bounded lookahead and the current 60-second batch; bundle objects themselves
// may be streamed from object storage and dropped after AddBundle returns.
//
// The builder consumes recording_bundle.v3 audio levels when present. Missing
// levels retain the conservative speech default, so v2 bundles remain usable
// for correctness testing even though production transcription quality depends
// on v3 capture.
type OpusTranscriptBundleSourceBuilder struct {
	track    recordingbundle.TrackIdentity
	streamer *OpusTranscriptStreamer

	started     bool
	lastTicks   uint32
	ticks       int64
	seenPackets uint64
}

func NewOpusTranscriptBundleSourceBuilder(track recordingbundle.TrackIdentity, handler OpusTranscriptBatchHandler) *OpusTranscriptBundleSourceBuilder {
	return &OpusTranscriptBundleSourceBuilder{track: track, streamer: NewOpusTranscriptStreamer(handler)}
}

func sameBundleTrack(left, right recordingbundle.TrackIdentity) bool {
	return left.TrackID == right.TrackID && left.Epoch == right.Epoch && left.MID == right.MID && left.Codec == right.Codec && left.Layer == right.Layer
}

// AddBundle consumes one canonical bundle in capture order. RTP timestamps in
// the bundle are already normalized to recording time by capture; this builder
// only extends the uint32 RTP clock across wraparound.
func (b *OpusTranscriptBundleSourceBuilder) AddBundle(bundle recordingbundle.Bundle) error {
	if !recordingbundle.BinaryBundleVersion(bundle.Version) {
		return fmt.Errorf("%w: transcript source requires binary recording bundle", errInvalidOpusTranscript)
	}
	found := false
	for _, fragment := range bundle.Fragments {
		if !sameBundleTrack(fragment.Track, b.track) {
			continue
		}
		found = true
		for _, packet := range fragment.Packets {
			if err := b.addPacket(packet); err != nil {
				return err
			}
		}
	}
	if !found {
		return fmt.Errorf("%w: microphone track fragment missing", errInvalidOpusTranscript)
	}
	return nil
}

func (b *OpusTranscriptBundleSourceBuilder) addPacket(packet recordingbundle.RTPPacket) error {
	if len(packet.Payload) != 0 {
		if _, err := recordingbundle.OpusPacketSamples(packet.Payload); err != nil {
			return fmt.Errorf("%w: bundle Opus packet: %v", errInvalidOpusTranscript, err)
		}
	}
	if !b.started {
		b.started = true
		b.lastTicks = packet.Timestamp
		b.ticks = int64(packet.Timestamp)
	} else {
		delta := int32(packet.Timestamp - b.lastTicks)
		if delta < 0 {
			return fmt.Errorf("%w: normalized RTP timestamp regressed", errInvalidOpusTranscript)
		}
		b.ticks += int64(delta)
		b.lastTicks = packet.Timestamp
	}
	b.seenPackets++
	return b.streamer.AddPacket(OpusTranscriptPacket{
		RTP: packet, AudioLevel: packet.AudioLevel, HasAudioLevel: packet.HasAudioLevel,
		RecordingRelativeMilliseconds: b.ticks * 1_000 / opusTranscriptClockRate,
	})
}

func (b *OpusTranscriptBundleSourceBuilder) Close() (OpusTranscriptStreamResult, error) {
	return b.streamer.Close()
}
