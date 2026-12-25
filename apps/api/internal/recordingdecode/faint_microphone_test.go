package recordingdecode

import (
	"bytes"
	"context"
	"encoding/binary"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/faintvoice"
)

var (
	normalVoice = []float64{-14, -11, -19, -10, -16, -12, -22, -11}
	faintVoice  = []float64{-38, -35, -44, -34, -41, -35, -47, -36}
	fan         = []float64{-40, -40.5, -40, -39.5}
)

// argumentRunner runs ffmpeg and keeps its last arguments.
type argumentRunner struct{ last []string }

func (r *argumentRunner) Run(ctx context.Context, name string, args ...string) ([]byte, error) {
	r.last = args
	return execCommandRunner{}.Run(ctx, name, args...)
}

// microphoneAt writes a microphone whose seconds have these levels, in a loop, as a tone.
func microphoneAt(t *testing.T, workspace, id string, seconds, packets int, levels ...float64) Source {
	t.Helper()
	samples := make([]int16, seconds*int(opusClockRate))
	for index := range samples {
		peak := math.Pow(10, levels[(index/int(opusClockRate))%len(levels)]/20)
		samples[index] = int16(32_767 * peak * math.Sin(2*math.Pi*200*float64(index)/float64(opusClockRate)))
	}
	path := filepath.Join(workspace, id+".wav")
	if err := createSilentWAV(path, int(opusClockRate), 1, int64(len(samples))); err != nil {
		t.Fatal(err)
	}
	file, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	var encoded bytes.Buffer
	_ = binary.Write(&encoded, binary.LittleEndian, samples)
	if _, err := file.WriteAt(encoded.Bytes(), wavHeaderBytes); err != nil {
		t.Fatal(err)
	}
	return Source{SourceID: id, Kind: "microphone", Path: id + ".wav", packetsPerSecond: slices.Repeat([]int{packets}, seconds)}
}

// mixOf mixes the microphones and returns the left channel and what ffmpeg was asked to do.
func mixOf(t *testing.T, workspace string, seconds int, sources ...Source) ([]int16, []string) {
	t.Helper()
	runner := &argumentRunner{}
	if err := os.RemoveAll(filepath.Join(workspace, "mix.wav")); err != nil {
		t.Fatal(err)
	}
	if _, err := writeMix(t.Context(), runner, "ffmpeg", workspace, sources, int64(seconds)*1000); err != nil {
		t.Fatal(err)
	}
	if left, err := filepath.Glob(filepath.Join(workspace, ".*")); err != nil || len(left) != 0 {
		t.Fatalf("the mix left %v behind, %v", left, err)
	}
	stereo := dtxWAVSamples(t, filepath.Join(workspace, "mix.wav"))
	channel := make([]int16, len(stereo)/2)
	for index := range channel {
		channel[index] = stereo[2*index]
	}
	return channel, runner.last
}

// levels reads each second as the rule does.
func levels(samples []int16) []float64 {
	var seconds []float64
	for second := range slices.Chunk(samples, int(opusClockRate)) {
		peak := 0.0
		for _, sample := range second[len(second)/3 : 2*len(second)/3] {
			peak = max(peak, math.Abs(float64(sample))/32_768)
		}
		seconds = append(seconds, 20*math.Log10(max(peak, 1e-6)))
	}
	return seconds
}

func TestAFaintMicrophoneIsRaisedInTheMix(t *testing.T) {
	requireFFmpeg(t)
	workspace := t.TempDir()
	mixed, _ := mixOf(t, workspace, 80, microphoneAt(t, workspace, "faint", 80, 50, faintVoice...))
	for second, level := range levels(mixed) {
		// The raise is the same all along, also for the first words, and the limiter holds the loudest at -8 dBFS.
		want := min(faintVoice[second%len(faintVoice)]+21, -8)
		if math.Abs(level-want) > 1.5 {
			t.Errorf("second %d is at %.1f, want %.1f", second, level, want)
		}
	}
}

// TestOtherMicrophonesAreMixedAsBefore compares each mix with the one ffmpeg is asked for when nothing is known about the voice.
func TestOtherMicrophonesAreMixedAsBefore(t *testing.T) {
	requireFFmpeg(t)
	for name, voice := range map[string]struct {
		levels  []float64
		packets int
	}{
		"normal voice":                   {normalVoice, 50},
		"fan":                            {fan, 50},
		"room noise of a silent speaker": {faintVoice, 3},
	} {
		t.Run(name, func(t *testing.T) {
			workspace := t.TempDir()
			source := microphoneAt(t, workspace, "voice", 40, voice.packets, voice.levels...)
			mixed, args := mixOf(t, workspace, 40, source)
			source.packetsPerSecond = nil
			before, argsBefore := mixOf(t, workspace, 40, source)
			if !slices.Equal(mixed, before) || !slices.Equal(args, argsBefore) {
				t.Error("the mix changed")
			}
			if strings.Contains(strings.Join(args, " "), "amultiply") {
				t.Error("the microphone was raised")
			}
		})
	}
}

func TestANormalVoiceNextToAFaintOneStaysAsItWas(t *testing.T) {
	requireFFmpeg(t)
	workspace := t.TempDir()
	normal := microphoneAt(t, workspace, "normal", 40, 50, normalVoice...)
	faint := microphoneAt(t, workspace, "faint", 40, 50, faintVoice...)
	faint.StartMS = 40_000
	mixed, _ := mixOf(t, workspace, 80, normal, faint)
	alone, _ := mixOf(t, workspace, 80, normal)
	if !slices.Equal(mixed[:40*48_000], alone[:40*48_000]) {
		t.Error("the normal voice changed")
	}
	if loudest := slices.Max(levels(mixed[41*48_000:])); math.Abs(loudest+13) > 1.5 {
		t.Errorf("the faint voice reaches %.1f, want about -13", loudest)
	}
}

func TestAVoiceThatTurnsNormalIsNoLongerRaised(t *testing.T) {
	workspace := t.TempDir()
	seconds := append(slices.Repeat(faintVoice, 5), slices.Repeat(normalVoice, 5)...)
	source := microphoneAt(t, workspace, "voice", len(seconds), 50, seconds...)
	raise, err := faintMicrophoneRaise(filepath.Join(workspace, source.Path), source.packetsPerSecond)
	if err != nil {
		t.Fatal(err)
	}
	for second, given := range raise {
		level := seconds[second]
		if second < 40 && given < 20 {
			t.Errorf("faint second %d is raised by %.1f", second, given)
		}
		if second > 41 && level+given > faintvoice.Target+0.1 && given > 0 {
			t.Errorf("normal second %d at %.0f is raised by %.1f", second, level, given)
		}
	}
	if slices.Max(raise[52:]) != 0 {
		t.Errorf("still raised after 12 normal seconds: %v", raise[52:])
	}
}

func requireFFmpeg(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg is required to mix")
	}
}
