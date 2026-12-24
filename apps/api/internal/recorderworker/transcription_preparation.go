package recorderworker

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"

	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
	"github.com/q9labs/chalk/apps/api/internal/recordingdecode"
	"github.com/q9labs/chalk/apps/api/internal/recordingpresentation"
	"github.com/q9labs/chalk/apps/api/internal/recordingrender"
)

// transcriptionPreparation turns each microphone of one Recording into
// committed Ogg Opus speech batches. A batch is uploaded the moment the
// chunker completes it, so only the batch being filled is held per microphone.
type transcriptionPreparation struct {
	attempt   *ProductionRenderAttempt
	timeline  recordingpresentation.Timeline
	intervals map[string]*microphoneInterval
	chunks    []preparedTranscriptionChunk
}

type preparedTranscriptionChunk struct {
	source  recordingpresentation.MediaSource
	startMS int64
	endMS   int64
	object  recordingrender.CommitObjectReference
}

type bundleLoader func(context.Context, recordingdecode.BundleFile) ([]byte, error)

// prepare streams every microphone once. Audio levels decide what is speech,
// or the sender's DTX when a bundle has no levels, and level alone
// does not prove digital silence: a microphone whose packets were all quiet
// but not explicitly silent is streamed again with every packet kept, as the
// PCM pipeline kept the whole nonzero track.
func (p *transcriptionPreparation) prepare(ctx context.Context, request recordingdecode.Request, load bundleLoader) error {
	quiet, err := p.stream(ctx, request, load, nil)
	if err != nil || len(quiet) == 0 {
		return err
	}
	_, err = p.stream(ctx, request, load, quiet)
	return err
}

func (p *transcriptionPreparation) stream(ctx context.Context, request recordingdecode.Request, load bundleLoader, passthrough map[string]bool) (map[string]bool, error) {
	streamers := make(map[string]*OpusTranscriptStreamer)
	sources := make(map[string]recordingpresentation.MediaSource)
	err := recordingdecode.StreamMicrophones(ctx, recordingdecode.MicrophoneRequest{
		Request: request, Load: load,
		Open: func(microphone recordingdecode.MicrophoneSource) (func(recordingbundle.RTPPacket) error, error) {
			source := microphone.Presentation
			if passthrough != nil && !passthrough[source.SourceID] {
				return func(recordingbundle.RTPPacket) error { return nil }, nil
			}
			streamer := NewOpusTranscriptStreamer(func(batch OpusTranscriptBatch) error { return p.persistBatch(ctx, source, batch) }, passthrough != nil)
			streamers[source.SourceID], sources[source.SourceID] = streamer, source
			return func(packet recordingbundle.RTPPacket) error {
				transcriptPacket, keep, err := p.admit(source.SourceID, packet, request.DurationMS, passthrough == nil)
				if err != nil || !keep {
					return err
				}
				return streamer.AddPacket(transcriptPacket)
			}, nil
		},
	})
	if err != nil {
		return nil, err
	}
	sourceIDs := make([]string, 0, len(streamers))
	for sourceID := range streamers {
		sourceIDs = append(sourceIDs, sourceID)
	}
	sort.Strings(sourceIDs)
	quiet := make(map[string]bool)
	for _, sourceID := range sourceIDs {
		result, err := streamers[sourceID].Close()
		if err != nil {
			return nil, err
		}
		if passthrough == nil {
			recordingdecode.LogTimeRegressions(ctx, "transcript", request.RecordingID, sources[sourceID], result.Packets, result.Regressed)
		}
		if !result.SawSpeech && result.SawQuiet {
			quiet[sourceID] = true
		}
	}
	return quiet, nil
}

// admit hands the chunker only whole Opus packets that end by the frozen
// presentation end. Capture stops on the wall clock, not on a 20 ms packet
// boundary, so the last packet of a microphone often starts inside the
// presentation and ends past it. Dropping that one packet (under 20 ms of
// trailing audio) keeps every Ogg granule, span map, chunk end and object
// duration derived from the same whole packets, all within the presentation.
// A packet's start is its RTP time floored to the millisecond, as the chunker
// places it; RTP time is already Recording-relative and never negative.
func (p *transcriptionPreparation) admit(sourceID string, packet recordingbundle.RTPPacket, durationMS int64, firstPass bool) (OpusTranscriptPacket, bool, error) {
	startMS := int64(packet.Timestamp) / opusTranscriptTicksPerMillisecond
	if len(packet.Payload) > 0 {
		samples, err := recordingbundle.OpusPacketSamples(packet.Payload)
		if err != nil {
			return OpusTranscriptPacket{}, false, fmt.Errorf("%w: microphone Opus packet: %v", ErrInvalidProductionRenderAttempt, err)
		}
		endTicks := startMS*opusTranscriptTicksPerMillisecond + int64(samples)
		if endTicks > durationMS*opusTranscriptTicksPerMillisecond {
			return OpusTranscriptPacket{}, false, nil
		}
		if firstPass {
			p.observe(sourceID, startMS, opusTranscriptCeilMillis(endTicks))
		}
	}
	return OpusTranscriptPacket{RTP: packet, AudioLevel: packet.AudioLevel, HasAudioLevel: packet.HasAudioLevel, RecordingRelativeMilliseconds: startMS}, true, nil
}

// observe records the Recording-clock span the microphone carried audio in,
// which decides whether another microphone overlaps a chunk.
func (p *transcriptionPreparation) observe(sourceID string, startMS, endMS int64) {
	interval := p.intervals[sourceID]
	if interval == nil {
		p.intervals[sourceID] = &microphoneInterval{sourceID: sourceID, startMS: startMS, endMS: endMS}
		return
	}
	interval.endMS = max(interval.endMS, endMS)
}

func (p *transcriptionPreparation) persistBatch(ctx context.Context, source recordingpresentation.MediaSource, batch OpusTranscriptBatch) error {
	if len(p.chunks) >= recordingrender.MaximumTranscriptionChunks {
		return fmt.Errorf("%w: recording transcription chunk count exceeds bound", ErrInvalidProductionRenderAttempt)
	}
	stableName := source.SourceID + ":" + strconv.FormatInt(batch.SourceStartMillis, 10) + ":" + strconv.FormatInt(batch.SourceEndMillis, 10)
	path := filepath.Join(p.attempt.workspace, fmt.Sprintf("transcription-%05d.ogg", len(p.chunks)))
	if err := os.WriteFile(path, batch.Audio, 0o600); err != nil {
		return fmt.Errorf("write recording transcription batch: %w", err)
	}
	duration := batch.SourceEndMillis - batch.SourceStartMillis
	object, err := p.attempt.persistFile(ctx, recordingrender.PurposeTranscriptionAudio, "audio:"+stableName, path, &duration)
	if removeErr := os.Remove(path); err == nil && removeErr != nil {
		err = fmt.Errorf("remove recording transcription batch: %w", removeErr)
	}
	if err != nil {
		return err
	}
	p.chunks = append(p.chunks, preparedTranscriptionChunk{source: source, startMS: batch.SourceStartMillis, endMS: batch.SourceEndMillis, object: object})
	return nil
}

// source commits the speaker-turn manifest over every uploaded batch. A
// Recording with no microphone speech has no transcription source.
func (p *transcriptionPreparation) source(ctx context.Context, input recordingrender.ResolvedInput) (*recordingrender.TranscriptionSource, error) {
	if len(p.chunks) == 0 {
		return nil, nil
	}
	sort.Slice(p.chunks, func(i, j int) bool {
		if p.chunks[i].startMS != p.chunks[j].startMS {
			return p.chunks[i].startMS < p.chunks[j].startMS
		}
		return p.chunks[i].source.SourceID < p.chunks[j].source.SourceID
	})
	intervals := make([]microphoneInterval, 0, len(p.intervals))
	for _, interval := range p.intervals {
		intervals = append(intervals, *interval)
	}
	authority := p.attempt.currentAuthority()
	chunks := make([]recordingrender.TranscriptionChunk, 0, len(p.chunks))
	for index, prepared := range p.chunks {
		source := prepared.source
		chunks = append(chunks, recordingrender.TranscriptionChunk{
			ChunkID: deterministicRenderID(authority, "chunk:"+source.SourceID+":"+strconv.FormatInt(prepared.startMS, 10)+":"+strconv.FormatInt(prepared.endMS, 10)),
			Index:   index, Generation: authority.FencingGeneration, StartMillis: prepared.startMS, EndMillis: prepared.endMS,
			SourceStartMillis: 0, SourceEndMillis: prepared.endMS - prepared.startMS,
			ParticipantRef: source.ParticipantID, ParticipantGeneration: source.ParticipantGeneration,
			DisplayNameSnapshot: participantDisplayNameAt(p.timeline, source.ParticipantID, prepared.startMS), TrackID: source.TrackID,
			TrackEpoch: strconv.FormatInt(source.Epoch, 10), IdentityKind: "participant", TrackClass: "microphone",
			Overlap: microphoneOverlap(intervals, source.SourceID, prepared.startMS, prepared.endMS), Object: prepared.object,
		})
	}
	manifestBytes, manifestSHA, err := MarshalTranscriptionSourceManifest(authority, input.PresentationSHA256, input.DurationMillis, chunks)
	if err != nil {
		return nil, fmt.Errorf("build recording transcription source: %w", err)
	}
	manifestPath := filepath.Join(p.attempt.workspace, "transcription-source.json")
	if err := os.WriteFile(manifestPath, manifestBytes, 0o600); err != nil {
		return nil, fmt.Errorf("write recording transcription source: %w", err)
	}
	manifest, err := p.attempt.persistFile(ctx, recordingrender.PurposeTranscriptionManifest, "transcription-manifest", manifestPath, nil)
	if err != nil {
		return nil, err
	}
	if !bytes.Equal(manifest.Object.SHA256, manifestSHA) {
		return nil, fmt.Errorf("%w: transcription source digest drift", ErrInvalidProductionRenderAttempt)
	}
	return &recordingrender.TranscriptionSource{SchemaVersion: recordingrender.TranscriptionSourceSchemaVersion, PresentationSHA256: append([]byte(nil), input.PresentationSHA256...), Manifest: manifest, Chunks: chunks}, nil
}
