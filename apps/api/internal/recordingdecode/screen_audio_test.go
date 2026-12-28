package recordingdecode

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/pion/webrtc/v4/pkg/media/oggreader"
	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
	"github.com/q9labs/chalk/apps/api/internal/recordingpresentation"
)

// A shared tab plays music and films, so it reaches the video in stereo. Nobody is speaking in it, so the transcript never reads it.
func TestASharedTabIsHeardInStereoAndNotTranscribed(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg is required to decode Opus")
	}
	const durationMS = 2_000
	request, _ := soundRequest(t, recordingpresentation.MediaKindScreenAudio, durationMS, leftOnlyOpus(t))
	result, err := Write(t.Context(), request)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Index.Sources) != 1 || result.Index.Sources[0].Kind != "screen_audio" || result.Index.Sources[0].Channels == nil || *result.Index.Sources[0].Channels != 2 {
		t.Fatalf("sources = %+v, want one stereo screen_audio source", result.Index.Sources)
	}
	for _, path := range []string{result.Index.Sources[0].Path, result.Index.Mix.Path} {
		left, right := stereoLevels(t, filepath.Join(request.OutputDirectory, path))
		if left < 3_000 || right > left/50 {
			t.Errorf("%s: left level %.0f, right level %.0f, want sound on the left only", path, left, right)
		}
	}

	err = StreamMicrophones(t.Context(), MicrophoneRequest{Request: request,
		Load: func(_ context.Context, file BundleFile) ([]byte, error) { return os.ReadFile(file.Path) },
		Open: func(source MicrophoneSource) (func(recordingbundle.RTPPacket) error, error) {
			t.Errorf("the transcript opened %+v", source)
			return func(recordingbundle.RTPPacket) error { return nil }, nil
		}})
	if err != nil {
		t.Fatal(err)
	}
}

// leftOnlyOpus is two seconds of a tone on the left channel, one packet every 20 ms.
func leftOnlyOpus(t *testing.T) (packets []recordingbundle.RTPPacket) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "tab.ogg")
	output, err := exec.CommandContext(t.Context(), "ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "aevalsrc=0.5*sin(2*PI*440*t)|0:s=48000:d=2",
		"-c:a", "libopus", "-b:a", "128k", "-page_duration", "20000", path).CombinedOutput()
	if err != nil {
		t.Fatalf("encode the tab's sound: %v: %s", err, output)
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	reader, _, err := oggreader.NewWith(file)
	if err != nil {
		t.Fatal(err)
	}
	for page := 0; ; page++ {
		payload, _, err := reader.ParseNextPage()
		if errors.Is(err, io.EOF) {
			return packets
		}
		if err != nil {
			t.Fatal(err)
		}
		// The first page after the header holds the tags.
		if page == 0 || len(packets) == 100 {
			continue
		}
		sequence := uint16(len(packets) + 1)
		packets = append(packets, recordingbundle.RTPPacket{SequenceNumber: sequence, ExtendedSequenceNumber: uint64(sequence), Timestamp: uint32(len(packets) * 960), SSRC: 1, Payload: payload})
	}
}

// stereoLevels is the loudness of each side of a 16-bit stereo WAV.
func stereoLevels(t *testing.T, path string) (left, right float64) {
	t.Helper()
	contents, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	samples := contents[wavHeaderBytes:]
	for offset := 0; offset+4 <= len(samples); offset += 4 {
		left += math.Pow(float64(int16(binary.LittleEndian.Uint16(samples[offset:]))), 2)
		right += math.Pow(float64(int16(binary.LittleEndian.Uint16(samples[offset+2:]))), 2)
	}
	frames := float64(len(samples) / 4)
	return math.Sqrt(left / frames), math.Sqrt(right / frames)
}
