package observability

import (
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// directOpusPreparationSources are the files whose errors reach a transcription
// preparation failure row. Their own words are canonical diagnostics, so the
// log must keep them; only text copied from elsewhere is redacted.
var directOpusPreparationSources = []string{
	"../recordingdecode/microphones.go", "../recordingdecode/spool_sources.go", "../recordingdecode/writer.go",
	"../recordingdecode/presentation_bound.go", "../recordingdecode/media.go", "../recordingdecode/types.go",
	"../recordingbundle/opus.go",
	"../recorderworker/transcription_attempt.go", "../recorderworker/transcription_preparation.go",
	"../recorderworker/opus_transcript_*.go", "../recorderworker/transcript_source.go",
	"../recorderworker/render_input_downloads.go", "../recorderworker/signed_object_transfer.go", "../recorderworker/render_attempt.go",
}

// On 12 Dec direct Ogg/Opus preparation started failing in production, and every
// render_source_preparation_failed log said only [redacted]: none of the new
// preparation errors were on the allowlist. Every static phrase those files
// write must now survive the log redaction.
func TestDirectOpusPreparationErrorsKeepTheirPhrases(t *testing.T) {
	phrases := directOpusPreparationPhrases(t)
	if len(phrases) < 40 {
		t.Fatalf("found only %d preparation phrases; did the sources move?", len(phrases))
	}
	for _, phrase := range phrases {
		if got := renderFailureDetail(phrase); got != phrase {
			t.Errorf("renderFailureDetail(%q) = %q; add the phrase to the allowlist", phrase, got)
		}
	}
}

func TestRenderFailureDetailKeepsDirectOpusChains(t *testing.T) {
	cases := []struct{ detail, want string }{
		{
			"prepare recording transcription speech: invalid decoded media bundle: microphone RTP packet arrived after its reorder window",
			"prepare recording transcription speech: invalid decoded media bundle: microphone RTP packet arrived after its reorder window",
		},
		{
			"prepare recording transcription speech: invalid Opus transcription input: interior audio gap is not representable in Opus frames",
			"prepare recording transcription speech: invalid Opus transcription input: interior audio gap is not representable in Opus frames",
		},
		{
			"prepare recording transcription speech: load encrypted bundle sequence 17: download recording capture: GET https://bucket.example/tenant/obj?X-Amz-Signature=abc: 403",
			"prepare recording transcription speech: load encrypted bundle sequence 17: [redacted]",
		},
		{
			"prepare recording transcription speech: invalid decoded media bundle: decrypt sequence 4: cipher: message authentication failed",
			"prepare recording transcription speech: invalid decoded media bundle: decrypt sequence 4: [redacted]",
		},
		{
			"prepare recording transcription speech: invalid decoded media bundle: track epoch is absent from presentation: track \"secret-track\" epoch 3",
			"prepare recording transcription speech: invalid decoded media bundle: track epoch is absent from presentation: [redacted]",
		},
		{
			"prepare recording transcription speech: invalid decoded media bundle: RTP timestamp exceeds presentation duration",
			"prepare recording transcription speech: invalid decoded media bundle: RTP timestamp exceeds presentation duration",
		},
		{"hello 12 world", "[redacted]"},
	}
	for _, tc := range cases {
		if got := renderFailureDetail(tc.detail); got != tc.want {
			t.Errorf("renderFailureDetail(%q)\n got %q\nwant %q", tc.detail, got, tc.want)
		}
	}
}

// directOpusPreparationPhrases returns every ": "-separated part of the error
// format strings in the preparation sources that carries no verb but %d, with
// each %d filled in, as the log would see it.
func directOpusPreparationPhrases(t *testing.T) []string {
	t.Helper()
	seen := map[string]bool{}
	var phrases []string
	for _, pattern := range directOpusPreparationSources {
		paths, err := filepath.Glob(pattern)
		if err != nil || len(paths) == 0 {
			t.Fatalf("no source matches %s", pattern)
		}
		for _, path := range paths {
			if strings.HasSuffix(path, "_test.go") {
				continue
			}
			file, err := parser.ParseFile(token.NewFileSet(), path, nil, 0)
			if err != nil {
				t.Fatal(err)
			}
			ast.Inspect(file, func(node ast.Node) bool {
				call, ok := node.(*ast.CallExpr)
				if !ok || len(call.Args) == 0 || !isErrorConstructor(call.Fun) {
					return true
				}
				literal, ok := call.Args[0].(*ast.BasicLit)
				if !ok || literal.Kind != token.STRING {
					return true
				}
				format, err := strconv.Unquote(literal.Value)
				if err != nil {
					t.Fatal(err)
				}
				for _, part := range strings.Split(format, ": ") {
					part = strings.ReplaceAll(part, "%d", "7")
					if part == "" || strings.Contains(part, "%") || seen[part] {
						continue
					}
					seen[part] = true
					phrases = append(phrases, part)
				}
				return true
			})
		}
	}
	return phrases
}

func isErrorConstructor(function ast.Expr) bool {
	selector, ok := function.(*ast.SelectorExpr)
	if !ok {
		return false
	}
	pkg, ok := selector.X.(*ast.Ident)
	return ok && ((pkg.Name == "fmt" && selector.Sel.Name == "Errorf") || (pkg.Name == "errors" && selector.Sel.Name == "New"))
}
