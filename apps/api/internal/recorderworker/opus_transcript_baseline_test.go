package recorderworker

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

type productionBaselineReport struct {
	Speakers          int     `json:"speakers"`
	SourceSeconds     float64 `json:"source_seconds"`
	ContinuousOggByte int     `json:"continuous_ogg_bytes"`
	PCM48Bytes        int     `json:"pcm48_bytes"`
	FLACBytes         int     `json:"flac_bytes"`
	FLACFiles         int     `json:"flac_files"`
	ChildCPUSeconds   float64 `json:"child_cpu_seconds"`
	WallSeconds       float64 `json:"wall_seconds"`
	ArtifactDirectory string  `json:"artifact_directory"`
}

// TestProductionTranscriptionBaselineArtifacts is deliberately opt-in: it is
// the measurement harness for the render-fleet baseline, not a unit test. It
// reproduces the production decomposition exactly: continuous Opus Ogg ->
// ffmpeg 48 kHz PCM -> WAV -> five-minute ffmpeg FLAC level-8 chunks ->
// ffprobe verification.
func TestProductionTranscriptionBaselineArtifacts(t *testing.T) {
	directory := os.Getenv("CHALK_PRODUCTION_BASELINE_DIR")
	if directory == "" {
		t.Skip("set CHALK_PRODUCTION_BASELINE_DIR to run the production baseline")
	}
	if err := os.MkdirAll(directory, 0o755); err != nil {
		t.Fatal(err)
	}
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg is required")
	}
	ffprobe, err := exec.LookPath("ffprobe")
	if err != nil {
		t.Skip("ffprobe is required")
	}
	corpus, _ := benchmarkOpusTranscriptCorpus()
	started := time.Now()
	var childCPU time.Duration
	var pcmBytes, flacBytes, oggBytes, flacFiles int
	run := func(name string, args ...string) {
		t.Helper()
		cpu, err := runMeasuredCommand(context.Background(), name, args...)
		childCPU += cpu
		if err != nil {
			t.Fatalf("%s failed after %s CPU: %v", name, cpu, err)
		}
	}
	for speaker, packets := range corpus {
		ogg := benchmarkContinuousOpusOgg(t, packets)
		oggBytes += len(ogg)
		oggPath := filepath.Join(directory, fmt.Sprintf("speaker-%d.ogg", speaker))
		pcmPath := filepath.Join(directory, fmt.Sprintf("speaker-%d.pcm", speaker))
		wavPath := filepath.Join(directory, fmt.Sprintf("speaker-%d.wav", speaker))
		if err := os.WriteFile(oggPath, ogg, 0o644); err != nil {
			t.Fatal(err)
		}
		run(ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-i", oggPath, "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-c:a", "pcm_s16le", "-f", "s16le", pcmPath)
		pcm, err := os.ReadFile(pcmPath)
		if err != nil {
			t.Fatal(err)
		}
		pcmBytes += len(pcm)
		if err := writeBaselineWAV(wavPath, pcm, 48_000); err != nil {
			t.Fatal(err)
		}
		for chunk := 0; chunk < 12; chunk++ {
			flacPath := filepath.Join(directory, fmt.Sprintf("speaker-%d-chunk-%02d.flac", speaker, chunk))
			plan, err := BuildTranscriptionAudioPlan(wavPath, flacPath, int64(chunk*300_000), 300_000)
			if err != nil {
				t.Fatal(err)
			}
			args := append([]string(nil), plan.Command[1:]...)
			run(ffmpeg, args...)
			probeCPU, err := runMeasuredCommand(context.Background(), ffprobe, "-v", "error", "-print_format", "json", "-show_streams", "-show_format", flacPath)
			childCPU += probeCPU
			if err != nil {
				t.Fatalf("ffprobe flac: %v", err)
			}
			info, err := os.Stat(flacPath)
			if err != nil {
				t.Fatal(err)
			}
			flacBytes += int(info.Size())
			flacFiles++
		}
	}
	report := productionBaselineReport{
		Speakers: len(corpus), SourceSeconds: 3 * 60 * 60, ContinuousOggByte: oggBytes, PCM48Bytes: pcmBytes,
		FLACBytes: flacBytes, FLACFiles: flacFiles, ChildCPUSeconds: childCPU.Seconds(), WallSeconds: time.Since(started).Seconds(), ArtifactDirectory: directory,
	}
	encoded, err := json.MarshalIndent(report, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(directory, "production-baseline.json"), append(encoded, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Logf("production baseline: %s", encoded)
}

func benchmarkContinuousOpusOgg(t *testing.T, input []OpusTranscriptPacket) []byte {
	t.Helper()
	packets := make([]opusTranscriptOutputPacket, 0, len(input))
	var end int64
	for _, packet := range input {
		frame, err := opusTranscriptFrameFromPacket(packet)
		if err != nil {
			t.Fatal(err)
		}
		packets = append(packets, opusTranscriptOutputPacket{payload: frame.payload, startOpusTicks: frame.startOpusTicks, endOpusTicks: frame.endOpusTicks, samples: frame.samples})
		end = frame.endOpusTicks
	}
	audio, err := muxOpusTranscriptOgg(packets, []OpusTranscriptSpan{{SourceStartOpusTicks: 0, SourceEndOpusTicks: end, PackedStartOpusTicks: 0}})
	if err != nil {
		t.Fatal(err)
	}
	return audio
}

func writeBaselineWAV(path string, pcm []byte, rate uint32) error {
	file, err := os.Create(path)
	if err != nil {
		return err
	}
	defer file.Close()
	header := make([]byte, 44)
	copy(header[0:4], "RIFF")
	binary.LittleEndian.PutUint32(header[4:8], uint32(36+len(pcm)))
	copy(header[8:12], "WAVE")
	copy(header[12:16], "fmt ")
	binary.LittleEndian.PutUint32(header[16:20], 16)
	binary.LittleEndian.PutUint16(header[20:22], 1)
	binary.LittleEndian.PutUint16(header[22:24], 1)
	binary.LittleEndian.PutUint32(header[24:28], rate)
	binary.LittleEndian.PutUint32(header[28:32], rate*2)
	binary.LittleEndian.PutUint16(header[32:34], 2)
	binary.LittleEndian.PutUint16(header[34:36], 16)
	copy(header[36:40], "data")
	binary.LittleEndian.PutUint32(header[40:44], uint32(len(pcm)))
	if _, err := file.Write(header); err != nil {
		return err
	}
	_, err = file.Write(pcm)
	return err
}
