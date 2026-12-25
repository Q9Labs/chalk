package recordingdecode

import (
	"bufio"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"slices"

	"github.com/q9labs/chalk/apps/api/internal/faintvoice"
)

const (
	// A raise changes slowly, so this many points a second describe it exactly enough.
	raisePointsPerSecond = 100
	// The level follows the loudest sample of each block, as WebRTC's audio energy does.
	levelBlocksPerSecond = 10
	// Enough speech to know a voice by, and for the raise to reach its height.
	beginningSeconds = 15
	// A raised microphone never gets louder than -8 dBFS, as in a live call.
	raisedMicrophoneLimiter = "alimiter=limit=0.4:attack=2:release=120:level=0"
)

// raiseFaintMicrophone writes the raise a faint microphone needs and returns
// its path, or "" for a microphone that stays as it is.
func raiseFaintMicrophone(directory, microphonePath string, source Source) (string, error) {
	raise, err := faintMicrophoneRaise(microphonePath, source.packetsPerSecond)
	if err != nil || raise == nil {
		return "", err
	}
	path := filepath.Join(directory, source.SourceID+".f32")
	return path, writeRaise(path, raise)
}

// faintMicrophoneRaise returns the raise a faint microphone needs in each of
// its seconds, in dB, or nil when its voice is loud enough as it is.
func faintMicrophoneRaise(path string, packetsPerSecond []int) ([]float64, error) {
	seconds, err := microphoneSeconds(path, packetsPerSecond)
	if err != nil {
		return nil, err
	}
	var policy faintvoice.Policy
	// The first seconds of speech decide how the recording begins, so its first words are heard too.
	for _, second := range firstSpeech(seconds) {
		policy.Observe(second)
	}
	raise := make([]float64, len(seconds))
	for index, second := range seconds {
		raise[index] = policy.Observe(second)
	}
	if slices.Max(append(raise, 0)) == 0 {
		return nil, nil
	}
	return raise, nil
}

func firstSpeech(seconds []faintvoice.Second) []faintvoice.Second {
	spoken := make([]faintvoice.Second, 0, beginningSeconds)
	for _, second := range seconds {
		if second.Voiced() && len(spoken) < beginningSeconds {
			spoken = append(spoken, second)
		}
	}
	return spoken
}

func microphoneSeconds(path string, packetsPerSecond []int) (seconds []faintvoice.Second, resultErr error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("open microphone WAV: %w", err)
	}
	defer func() {
		resultErr = errors.Join(resultErr, closeFileWithContext(file, "close microphone WAV"))
	}()
	if _, err := file.Seek(wavHeaderBytes, io.SeekStart); err != nil {
		return nil, fmt.Errorf("seek microphone WAV: %w", err)
	}
	input := bufio.NewReaderSize(file, 1<<20)
	block := make([]byte, 2*opusClockRate/levelBlocksPerSecond)
	for {
		var energy float64
		blocks := 0
		for ; blocks < levelBlocksPerSecond; blocks++ {
			if _, err = io.ReadFull(input, block); err != nil {
				break
			}
			peak := peakSample(block)
			energy += peak * peak / levelBlocksPerSecond
		}
		if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
			return nil, fmt.Errorf("read microphone WAV: %w", err)
		}
		if blocks == 0 {
			return seconds, nil
		}
		second := faintvoice.Second{Level: 10 * math.Log10(max(energy, 1e-12))}
		if len(seconds) < len(packetsPerSecond) {
			second.Packets = packetsPerSecond[len(seconds)]
		}
		seconds = append(seconds, second)
		if err != nil {
			return seconds, nil
		}
	}
}

func peakSample(block []byte) float64 {
	peak := 0
	for index := 0; index < len(block); index += 2 {
		sample := int(int16(binary.LittleEndian.Uint16(block[index:])))
		peak = max(peak, sample, -sample)
	}
	return float64(peak) / 32_768
}

// writeRaise writes the raise as a stream of factors for ffmpeg to multiply the
// microphone with. Between two seconds it passes through the lower of the two,
// so a loud second is never raised by more than its own amount. It runs two
// seconds past the end, because the shorter stream ends the product.
func writeRaise(path string, raise []float64) error {
	encoded := make([]byte, 0, 4*raisePointsPerSecond*(len(raise)+2))
	at := func(second int) float64 { return raise[min(max(second, 0), len(raise)-1)] }
	for second := range len(raise) + 2 {
		start, middle, end := min(at(second-1), at(second)), at(second), min(at(second), at(second+1))
		for point := range raisePointsPerSecond {
			position := 2 * float64(point) / raisePointsPerSecond
			decibels := start + (middle-start)*position
			if position > 1 {
				decibels = middle + (end-middle)*(position-1)
			}
			encoded = binary.LittleEndian.AppendUint32(encoded, math.Float32bits(float32(math.Pow(10, decibels/20))))
		}
	}
	if err := os.WriteFile(path, encoded, 0o600); err != nil {
		return fmt.Errorf("write microphone raise: %w", err)
	}
	return nil
}
