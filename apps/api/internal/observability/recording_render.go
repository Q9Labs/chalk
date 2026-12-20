package observability

import (
	"context"
	"log/slog"
	"strings"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"go.opentelemetry.io/otel/trace"
)

// LogRenderAttemptFailure is the API's record of a render attempt failure, written when it
// accepts the worker's fenced report. The input carries the stage code the worker chose.
func LogRenderAttemptFailure(ctx context.Context, logger *slog.Logger, input recordingpipeline.FailureInput) {
	span := trace.SpanContextFromContext(ctx)
	logger.WarnContext(ctx, "recording render attempt failed",
		"event", "recording.render_attempt_failed", "job_id", input.JobID.String(),
		"attempt_count", input.AttemptCount, "fencing_generation", input.FencingGeneration,
		"error_code", input.ErrorCode, "error_detail", renderFailureDetail(input.ErrorDetail),
		"trace_id", span.TraceID().String(), "span_id", span.SpanID().String())
}

// LogRenderStage records one stage of a render attempt: its name, outcome and wall time.
// Recording and job ids come from the attempt context.
func LogRenderStage(ctx context.Context, stage string, succeeded bool, duration time.Duration) {
	Recorder.RecordRenderStage(ctx, stage, succeeded, duration)
	level, outcome := slog.LevelInfo, "succeeded"
	if !succeeded {
		level, outcome = slog.LevelWarn, "failed"
	}
	slog.Log(ctx, level, "recording render stage finished",
		"event", "recording.render_stage", "stage", stage, "outcome", outcome, "duration_ms", duration.Milliseconds())
}

// renderFailurePhrases are the canonical internal diagnostics a render failure log may keep.
// A number in a phrase is written as %d and matches any run of digits standing as its own word.
var renderFailurePhrases = phraseSet(
	"decode authenticated recording media", "decode authenticated recording microphone media",
	"recording media decode failed", "invalid production recording render attempt",
	"H264 variable frame timing exceeds bound", "H264 access unit exceeds size bound",
	"H264 timestamp regressed", "H264 interval is empty", "VP8 frame exceeds size bound",
	"recording capture sequence or byte bound", "recording transcription chunk count exceeds bound",
	"recording asset manifest authority mismatch", "recording asset manifest has trailing data",
	"recording presentation does not match render authority or profile",
	"recording presentation does not match transcription authority",
	"resolved recording render input does not match its claim",
	"recording has no decodable video or audio", "context canceled", "context deadline exceeded",
	"resolve recording render input", "resolve recording transcription input",
	"download recording presentation", "download recording asset manifest",
	"read recording presentation", "decode recording presentation", "verify encoded recording",
	"compose recording video", "commit recording Artifact", "commit recording transcription preparation",
	"render attempt failed without a cause", "write H264 RTP", "parse H264 access unit", "mux H264 access unit",
	"invalid recorder control-plane response", "response body malformed", "response content rejected", "request not encodable",
	// Render attempt input, download and commit steps shared with transcription preparation.
	"access recording capture epoch %d key", "build recording media expectation",
	"capture ready time is absent", "committed recording render object facts changed",
	"create recording asset directory", "create recording bundle directory",
	"create recording render workspace", "decode recording asset manifest", "digest recording render commit",
	"downloaded recording render object facts do not match authority", "download recording asset %d",
	"download recording capture sequence %d", "encode immutable recording input",
	"encode recording media facts", "finalized recording render object changed its reservation",
	"missing or invalid transcription policy", "missing recording download", "read recording asset manifest",
	"recording asset manifest entry %d mismatch", "recording capture epoch %d key mismatch",
	"recording capture epoch authority changed", "recording capture key authority",
	"recording input changed during grant refresh", "refresh recording input grants",
	"secure recording render workspace",
	// Direct Ogg/Opus transcription preparation (recordingdecode, recordingbundle and the
	// recorder worker's transcription files). recording_render_test.go fails when one is missing.
	"audio packet size", "build recording transcription source", "bundle path is not a regular file",
	"bundle path is required", "capture epoch regressed", "capture sequence %d has no download",
	"conflicting source RTP packets share an extended sequence", "corrupt RTP spool packet",
	"create decoded media directory", "create decoded media workspace",
	"create recording transcription bundle directory", "create RTP spool",
	"decode recording transcription presentation", "decoded media output limit exceeded", "decrypt sequence %d",
	"digest recording transcription preparation", "discontinuity count exceeds bound",
	"download recording transcription presentation", "duplicate included source kind",
	"emit outside speech run", "empty payload", "empty speech batch", "encode decoded media index",
	"encode transcription source manifest", "encrypted bundle input exceeds bound",
	"encrypted bundle size changed while reading", "encrypted object checksum mismatch",
	"extended RTP sequence does not match wire sequence", "included source kind", "inspect output directory",
	"interior audio gap is not representable in Opus frames", "invalid bundle file authority",
	"invalid decoded media bundle", "invalid decoded media request", "invalid Opus transcription input",
	"load encrypted bundle sequence %d", "microphone Opus packet",
	"microphone RTP packet arrived after its reorder window", "missing frame count", "Ogg packet size",
	"output directory", "output directory already exists", "output parent is unavailable",
	"open RTP spool", "overlapping packet media time", "packet exceeds %d milliseconds", "packet exceeds batch duration",
	"prepare recording transcription speech", "presentation", "presentation authority mismatch",
	"presentation kind cannot decode codec", "presentation source identity changed", "presentation track identity is ambiguous",
	"publish decoded media directory", "publish decoded media index", "read encrypted bundle",
	"read recording transcription presentation", "recording-relative packet order",
	"remove recording capture bundle", "remove recording transcription batch",
	"remove recording transcription presentation", "remove RTP spool", "read RTP spool", "RTP timestamp exceeds presentation duration", "secure decoded media workspace",
	"sequence %d", "sequence %d authority mismatch", "source RTP payload exceeds bound",
	"source RTP recovery generation regressed", "source RTP run sequence regressed", "source span tag",
	"source track identity mutated", "track epoch is absent from presentation", "transcription preparation requires an enabled policy",
	"transcription source chunk %d has invalid authenticated identity",
	"transcription source chunk %d has invalid committed object facts",
	"transcription source chunk %d has invalid identity or timing",
	"transcription source chunk %d has invalid source timing", "transcription source digest drift",
	"transcription source manifest authority is invalid", "write decoded media index",
	"write recording transcription batch", "write recording transcription source", "zero frame count",
)

func phraseSet(phrases ...string) map[string]bool {
	set := make(map[string]bool, len(phrases))
	for _, phrase := range phrases {
		set[phrase] = true
	}
	return set
}

// canonicalPhrase writes every all-digit word of part as %d, so a sequence or chunk
// number does not decide whether the phrase is known.
func canonicalPhrase(part string) string {
	words := strings.Split(part, " ")
	for index, word := range words {
		if word != "" && strings.Trim(word, "0123456789") == "" {
			words[index] = "%d"
		}
	}
	return strings.Join(words, " ")
}

func renderFailureDetail(detail string) string {
	const maximumBytes = 512
	if len(detail) > maximumBytes {
		detail = detail[:maximumBytes]
	}
	// Emit canonical internal diagnostics, not words copied out of untrusted
	// provider errors, object paths, credentials, or media-derived text. A known
	// phrase differs from its canonical form only in digits, so it is kept as written.
	var result []string
	for _, part := range strings.Split(detail, ": ") {
		canonical := "[redacted]"
		if renderFailurePhrases[canonicalPhrase(part)] {
			canonical = part
		}
		if canonical != "[redacted]" || len(result) == 0 || result[len(result)-1] != canonical {
			result = append(result, canonical)
		}
	}
	redacted := strings.Join(result, ": ")
	if len(redacted) > maximumBytes {
		redacted = redacted[:maximumBytes]
	}
	return redacted
}
