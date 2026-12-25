package recordingdecode

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"math/rand/v2"
	"os"
	"runtime"
	"slices"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
)

const randomTracks, randomTrackMS = 150, int64(9_000)

// randomTrack is a track whose stored times may do anything within the recording: go on, stand still, jump either way,
// or have no order at all. Some packets are missing and some are empty,
// but not those of the first picture, without which there is nothing to show.
func randomTrack(random *rand.Rand, codec string) []recordingbundle.RTPPacket {
	rate, wild := videoClockRate, random.IntN(4) == 0
	if codec == "opus" {
		rate = opusClockRate
	}
	limit := uint64(randomTrackMS) * rate / 1_000
	var packets []recordingbundle.RTPPacket
	at, sequence := random.Uint64N(limit), 1+random.IntN(1_000)
	for picture := range 20 + random.IntN(100) {
		payloads := [][]byte{{[]byte{0x40, 0x48, 0x50, 0x58}[random.IntN(4)], 1, 2}} // 10, 20, 40 or 60 ms of sound
		switch codec {
		case "h264":
			payloads = [][]byte{{0x41, 1, 2, 3}, {0x41, 4, 5, 6}}
			if picture%30 == 0 {
				payloads = [][]byte{{0x67, 1, 2, 3}, {0x68, 1, 2}, {0x65, 4, 5, 6}}
			}
		case "vp8":
			id := []byte{0x80, 0x80 | byte(picture>>8), byte(picture)}
			payloads = [][]byte{slices.Concat([]byte{0x90}, id, []byte{0x11, 1, 2, 3}), slices.Concat([]byte{0x80}, id, []byte{4, 5, 6})}
			if picture%30 == 0 {
				payloads[0] = slices.Concat([]byte{0x90}, id, []byte{0x10, 0, 0, 0x9d, 1, 0x2a, 160, 0, 120, 0, 1, 2})
			}
		}
		for i, payload := range payloads {
			sequence++
			if picture > 0 && random.IntN(50) == 0 {
				continue // lost
			}
			if picture > 0 && random.IntN(50) == 0 {
				payload = nil
			}
			packets = append(packets, recordingbundle.RTPPacket{SequenceNumber: uint16(sequence), ExtendedSequenceNumber: uint64(sequence), Timestamp: uint32(at), SSRC: 1, Marker: i == len(payloads)-1, Payload: payload})
		}
		step := rate / 50
		switch kind := random.IntN(20); {
		case wild:
			at = random.Uint64N(limit + 1)
		case kind == 0:
			at -= min(at, random.Uint64N(3*rate))
		case kind == 1:
			at += random.Uint64N(3 * rate)
		case kind > 2: // 2 stands still
			at += step
		}
		at = min(at, limit)
	}
	return packets
}

// randomTrackRunner stands in for ffmpeg: it makes the files and finds that every VP8 picture decodes.
type randomTrackRunner struct{}

func (randomTrackRunner) Run(_ context.Context, _ string, args ...string) ([]byte, error) {
	output := []byte("media")
	if slices.Contains(args, "framecrc") {
		pictures, err := os.ReadFile(args[slices.Index(args, "-i")+1])
		if err != nil {
			return nil, err
		}
		var lines bytes.Buffer
		previous := int64(-1)
		for offset := 32; offset < len(pictures); offset += 12 + int(binary.LittleEndian.Uint32(pictures[offset:])) {
			at := int64(binary.LittleEndian.Uint64(pictures[offset+4:]))
			if at <= previous {
				return nil, fmt.Errorf("a picture at %d follows one at %d", at, previous)
			}
			previous = at
			fmt.Fprintf(&lines, "0, %d, %d, 1, 1, 0x0\n", at, at)
		}
		output = lines.Bytes()
	} else if slices.Contains(args, "s16le") {
		output = make([]byte, 960)
	}
	return nil, os.WriteFile(args[len(args)-1], output, 0o600)
}

func TestNoStoredTimesRefuseARecording(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the decoder syncs its files and folders before it publishes them, which Windows refuses, and it runs only on Linux recorders")
	}
	for _, codec := range []string{"opus", "h264", "vp8"} {
		t.Run(codec, func(t *testing.T) {
			t.Parallel()
			for seed := range uint64(randomTracks) {
				packets := randomTrack(rand.New(rand.NewPCG(seed, 27)), codec)
				var request Request
				if codec == "opus" {
					request, _ = dtxRequest(t, randomTrackMS, packets)
				} else {
					healthy := randomTrack(rand.New(rand.NewPCG(0, 0)), codec) // a recording that shows nothing is an error
					request = policyBundleRequest(t, codec, [][]recordingbundle.RTPPacket{packets, healthy}, randomTrackMS)
				}
				request.Runner = randomTrackRunner{}
				if _, err := Write(t.Context(), request); err != nil {
					t.Fatalf("seed %d: the recording was refused: %v", seed, err)
				}
			}
		})
	}
}
