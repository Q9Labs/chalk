package recorderworker

import (
	"fmt"
	"math"
	"testing"
)

// opusTranscriptLevellessSpeechSection is speech as production captures it:
// recording_bundle.v1 carries no RFC 6464 level.
func opusTranscriptLevellessSpeechSection(startMS, endMS int64) opusTranscriptTestSection {
	return opusTranscriptTestSection{startMS: startMS, endMS: endMS, payload: opusTranscriptSpeechFrame}
}

// A packet start is whole milliseconds on the Recording clock, so a capture
// clock correction can move the rest of a talk spurt by any number of
// milliseconds. Opus conceals only whole 2.5 ms frames, so a jump that is not
// a multiple of 5 ms used to fail the whole Recording's transcript with
// "interior audio gap is not representable in Opus frames" on every attempt.
func TestOpusTranscriptUnevenGapInsideSpeechKeepsTheRun(t *testing.T) {
	for _, leveled := range []bool{true, false} {
		for _, jumpMS := range []int64{1, 2, 3, 4, 5, 6, 7, 9, 13, 37, 251, 901} {
			t.Run(fmt.Sprintf("leveled=%t/jump=%dms", leveled, jumpMS), func(t *testing.T) {
				section := opusTranscriptSpeechSection
				if !leveled {
					section = opusTranscriptLevellessSpeechSection
				}
				resumeMS := 2_000 + jumpMS
				batches, err := chunkOpusTranscript(opusTranscriptTestPackets(section(1_000, 2_000), section(resumeMS, resumeMS+1_000)))
				if err != nil {
					t.Fatalf("chunk transcript: %v", err)
				}
				if len(batches) != 1 {
					t.Fatalf("batches = %d, want one run", len(batches))
				}
				batch := batches[0]
				spans := batch.Spans
				first, last := spans[0], spans[len(spans)-1]
				packed := last.PackedStartOpusTicks + last.SourceEndOpusTicks - last.SourceStartOpusTicks
				if math.Abs(batch.DurationSeconds-float64(packed)/opusTranscriptClockRate) > 0.000001 {
					t.Fatalf("duration %fs does not match the span map's %d packed ticks", batch.DurationSeconds, packed)
				}
				// Concealment covers the jump but for its last partial 2.5 ms frame,
				// which becomes the only break in the span map.
				left := (jumpMS * opusTranscriptTicksPerMillisecond) % opusTranscriptConcealmentTicks
				if lost := last.SourceEndOpusTicks - first.SourceStartOpusTicks - packed; lost != left {
					t.Fatalf("%d source ticks left out of the packed audio, want %d", lost, left)
				}
				wantSpans := 1
				if left != 0 {
					wantSpans = 2
				}
				if len(spans) != wantSpans {
					t.Fatalf("spans = %+v, want %d", spans, wantSpans)
				}
				// The packet after the jump still maps to its own Recording time.
				resume := (resumeMS - batch.SourceStartMillis) * opusTranscriptTicksPerMillisecond
				packedResume := float64(resume-first.SourceStartOpusTicks-left) / opusTranscriptClockRate
				got, err := opusTranscriptSourceSeconds(batch, packedResume, opusTranscriptEdgeStart)
				if err != nil {
					t.Fatalf("map packed %fs: %v", packedResume, err)
				}
				if want := float64(resume) / opusTranscriptClockRate; math.Abs(got-want) > 0.000001 {
					t.Fatalf("packet after the jump maps to %fs, want %fs", got, want)
				}
				verifyOpusTranscriptOgg(t, batch, int64(batch.DurationSeconds*1_000+0.5))
			})
		}
	}
}
