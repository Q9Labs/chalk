package recordingdecode

import (
	"bytes"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/pion/rtp/codecs"
	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
	"github.com/q9labs/chalk/apps/api/internal/recordingpresentation"
)

func regressionPacket(sequence int, milliseconds int64, rate uint64, payload []byte, marker bool) recordingbundle.RTPPacket {
	return recordingbundle.RTPPacket{
		SequenceNumber: uint16(sequence), ExtendedSequenceNumber: uint64(sequence), Timestamp: uint32(uint64(milliseconds) * rate / 1000),
		SSRC: 1, PayloadType: 96, Marker: marker, Payload: payload,
	}
}

func needFFmpeg(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg is required")
	}
}

// Observed on 8 and 10 December 2026: two classes have no transcript, because a microphone packet in each was stored at
// a time the packet before it already filled. The recorder stored a microphone's first two packets at one time when the
// network swapped them, and a sender's clock can jump back.
func TestAMicrophoneWhoseTimeGoesBackKeepsItsRecording(t *testing.T) {
	needFFmpeg(t)
	tone := dtxTestTone(t)
	for name, test := range map[string]struct {
		first      int64                    // when the microphone's first sound is sent
		at         func(packet int64) int64 // how long after that each 20 ms packet is stored
		start, end int64                    // what the index says went back
		early      int64                    // how much earlier than it was sent the last sound ends
	}{
		"the first two packets were swapped": {first: 1_000, at: func(packet int64) int64 { return max(0, packet-1) * 20 }, start: 1_000, end: 1_020, early: 20},
		"the clock jumps back 500 ms":        {first: 1_000, at: jumpsBack(75, 20, 500), start: 2_000, end: 2_500},
		"the clock jumps back 60 s":          {first: 61_000, at: jumpsBack(75, 20, 60_000), start: 61_500, end: 62_500},
		"the clock jumps back to before the recording": {first: 1_000, at: func(packet int64) int64 {
			return max(-1_000, jumpsBack(75, 20, 60_000)(packet)) // the recorder stores no time below zero
		}, start: 1_500, end: 2_500, early: 80},
	} {
		t.Run(name, func(t *testing.T) {
			var packets []recordingbundle.RTPPacket
			for packet := range int64(150) {
				packets = append(packets, regressionPacket(int(packet)+1, test.first+test.at(packet), opusClockRate, tone, false))
			}
			last := test.first + 3_000 - test.early
			request, runner := dtxRequest(t, last, packets)
			result, err := Write(t.Context(), request)
			if err != nil {
				t.Fatalf("the recording was refused: %v", err)
			}
			if got := result.Index.Discontinuities; len(got) != 1 || got[0].Reason != "timestamp_regression" || got[0].StartMS != test.start || got[0].EndMS != test.end {
				t.Errorf("discontinuities = %+v, want one timestamp_regression from %d to %d ms", got, test.start, test.end)
			}
			if segments := runner.segments.Load(); segments != 1 {
				t.Errorf("decoded %d Opus segments, want 1", segments)
			}
			if len(result.Index.Sources) != 1 || result.Index.Sources[0].StartMS != test.first || result.Index.Sources[0].EndMS != last {
				t.Fatalf("microphone source = %+v, want %d to %d ms", result.Index.Sources, test.first, last)
			}
			samples := dtxWAVSamples(t, filepath.Join(request.OutputDirectory, result.Index.Sources[0].Path))
			for from := 0; from+100 <= int(last-test.first); from += 100 {
				if rms(samples, from, from+100) == 0 {
					t.Errorf("nothing is heard from %d to %d ms", test.first+int64(from), test.first+int64(from)+100)
				}
			}
		})
	}
}

// jumpsBack is a clock that ticks once every step ms, and at the packet or picture number at jumps back and stays there.
func jumpsBack(at, step, milliseconds int64) func(int64) int64 {
	return func(index int64) int64 {
		if index >= at {
			return index*step - milliseconds
		}
		return index * step
	}
}

// Only the first few sounds behind are left out. The rest is where it was sent, also when the recorder itself finds the
// lost time later and stores the right one again.
func TestSoundGoesOnInItsPlaceAfterAJump(t *testing.T) {
	const minute = int64(60_000)
	for name, test := range map[string]struct {
		stored  func(packet int64) int64 // the time that is wrong, less the right one
		leftOut int
	}{
		"nothing goes back":            {stored: func(int64) int64 { return 0 }},
		"two packets are behind":       {stored: func(packet int64) int64 { return -40 * step(packet >= 100 && packet < 102) }, leftOut: 2},
		"a jump back that stays":       {stored: func(packet int64) int64 { return -minute * step(packet >= 100) }, leftOut: 4},
		"a second jump back":           {stored: func(packet int64) int64 { return -minute*step(packet >= 100) - 500*step(packet >= 200) }, leftOut: 8},
		"the right time is back later": {stored: func(packet int64) int64 { return -minute * step(packet >= 100 && packet < 3_200) }, leftOut: 4},
	} {
		t.Run(name, func(t *testing.T) {
			order, leftOut := NewSoundOrder(recordingpresentation.MediaSource{}, 3*minute), 0
			for packet := range int64(4_000) {
				right := minute + packet*20
				placed := order.Place(regressionPacket(int(packet)+1, right+test.stored(packet), opusClockRate, []byte{0x48, 1, 2}, false))
				if len(placed.Payload) == 0 {
					leftOut++
				} else if at := int64(placed.Timestamp) / 48; at != right {
					t.Fatalf("packet %d is placed at %d ms, want %d ms", packet, at, right)
				}
			}
			if leftOut != test.leftOut {
				t.Errorf("%d packets are left out, want %d", leftOut, test.leftOut)
			}
		})
	}
}

func step(on bool) int64 {
	if on {
		return 1
	}
	return 0
}

// A clock that jumps back to before the recording stands still at one time, because the recorder stores none below zero.
// Its pictures stand still too, so the log line has to name that case.
func TestTheLogNamesAJumpToBeforeTheStart(t *testing.T) {
	logger := slog.Default()
	t.Cleanup(func() { slog.SetDefault(logger) })
	for _, codec := range []string{"opus", "h264", "vp8"} {
		for name, test := range map[string]struct {
			back   int64
			before bool
		}{
			"within the recording": {back: 5_000},
			"to before the start":  {back: 60_000, before: true},
		} {
			t.Run(codec+" "+name, func(t *testing.T) {
				var output bytes.Buffer
				slog.SetDefault(slog.New(slog.NewTextHandler(&output, nil)))
				source := recordingpresentation.MediaSource{Kind: recordingpresentation.MediaKindCamera}
				order, regressions := NewSoundOrder(recordingpresentation.MediaSource{Kind: recordingpresentation.MediaKindMicrophone}, 60_000), timeRegressions{}
				clock := pictureClock{regressions: &regressions, limit: 60 * uint32(videoClockRate), inPlace: true}
				for index := range int64(200) {
					at := max(0, 10_000+jumpsBack(100, 20, test.back)(index))
					if codec == "opus" {
						order.Place(regressionPacket(int(index), at, opusClockRate, []byte{0x48, 1, 2}, false))
						continue
					}
					for part := range 8 {
						packet := regressionPacket(int(index)*8+part, at, videoClockRate, []byte{0x90, 0x80, 0x80, byte(index), 1, 2}, part == 7)
						placed := clock.next(packet, codec == "vp8")
						regressions.count(uint64(packet.Timestamp), uint64(placed), videoClockRate, clock.inPlace)
					}
				}
				if codec == "opus" {
					order.Log(t.Context(), "recording")
				} else {
					regressions.log(t.Context(), "file", "recording", source)
				}
				if line := output.String(); !strings.Contains(line, fmt.Sprintf("jumped_before_start=%t", test.before)) {
					t.Errorf("the log says %q, want jumped_before_start=%t", line, test.before)
				}
			})
		}
	}
}

// A VP8 picture that is newer than the last one goes on in its place after a jump, also when pictures between them were
// lost. A picture of another layer has a time of its own.
func TestOnlyANewerPictureOfTheSameLayerIsMoved(t *testing.T) {
	regressions := timeRegressions{}
	clock := pictureClock{regressions: &regressions, limit: 100 * uint32(videoClockRate)}
	for _, picture := range []struct {
		ssrc         uint32
		id           uint16
		stored, want uint32
	}{
		{ssrc: 1, id: 10, stored: 900_000, want: 900_000},
		{ssrc: 2, id: 11, stored: 900_000, want: 900_000},
		{ssrc: 1, id: 11, stored: 903_000, want: 903_000},
		{ssrc: 1, id: 14, stored: 90_000, want: 903_001},
		{ssrc: 1, id: 15, stored: 93_000, want: 903_002},
		{ssrc: 1, id: 16, stored: 96_000, want: 903_003},
		{ssrc: 1, id: 17, stored: 99_000, want: 903_004},
		{ssrc: 1, id: 18, stored: 102_000, want: 915_001},
		{ssrc: 1, id: 21, stored: 111_000, want: 924_001},
		{ssrc: 1, id: 11, stored: 90_000, want: 903_001}, // repeated from before
		{ssrc: 1, id: 22, stored: 114_000, want: 927_001},
	} {
		packet := recordingbundle.RTPPacket{SSRC: picture.ssrc, Timestamp: picture.stored, Payload: []byte{0x90, 0x80, 0x80 | byte(picture.id>>8), byte(picture.id), 1, 2}}
		if placed := clock.next(packet, true); placed != picture.want {
			t.Errorf("picture %d of layer %d is placed at %d, want %d", picture.id, picture.ssrc, placed, picture.want)
		}
	}
}

// Every picture but the first needs the one before it, so a picture that is left out would spoil all that follow. The
// file must therefore show each picture that was sent, unharmed, also when the clock jumps back or two swap places.
func TestPicturesWhoseTimeGoesBackAreAllKept(t *testing.T) {
	needFFmpeg(t)
	const count, frameMS = 60, 40
	for _, codec := range []string{"h264", "vp8"} {
		pictures, sent := regressionPictures(t, codec, count)
		for name, test := range map[string]struct {
			first int64
			at    func(picture int64) int64
		}{
			"the clock jumps back 400 ms": {first: 100, at: jumpsBack(30, frameMS, 400)},
			"the clock jumps back 60 s":   {first: 61_000, at: jumpsBack(30, frameMS, 60_000)},
			"one picture is stored too early": {first: 100, at: func(picture int64) int64 {
				if picture == 20 {
					picture -= 2
				}
				return picture * frameMS
			}},
		} {
			t.Run(codec+" "+name, func(t *testing.T) {
				var packets []recordingbundle.RTPPacket
				for index, picture := range pictures {
					for i, payload := range picture {
						packets = append(packets, regressionPacket(len(packets)+1, test.first+test.at(int64(index)), videoClockRate, payload, i == len(picture)-1))
					}
				}
				request := policyBundleRequest(t, codec, [][]recordingbundle.RTPPacket{packets}, test.first+count*frameMS+100)
				result, err := Write(t.Context(), request)
				if err != nil {
					t.Fatalf("the recording was refused: %v", err)
				}
				if len(result.Index.Sources) != 1 {
					t.Fatalf("sources = %+v, want the camera", result.Index.Sources)
				}
				// After a jump the pictures go on where they were, at most one picture early.
				if end := test.first + count*frameMS; result.Index.Sources[0].EndMS < end-frameMS || result.Index.Sources[0].EndMS > end {
					t.Errorf("the camera ends at %d ms, want %d ms", result.Index.Sources[0].EndMS, end)
				}
				if shown := pictureHashes(t, filepath.Join(request.OutputDirectory, result.Index.Sources[0].Path)); !slices.Equal(shown, sent) {
					t.Errorf("the file shows %d pictures, want the %d that were sent, in their order", len(shown), len(sent))
				}
				regressions := 0
				for _, gap := range result.Index.Discontinuities {
					if gap.Reason != "timestamp_regression" {
						t.Errorf("unexpected discontinuity %+v", gap)
					}
					regressions++
				}
				if regressions != 1 {
					t.Errorf("discontinuities = %+v, want one timestamp_regression", result.Index.Discontinuities)
				}
			})
		}
	}
}

// regressionPictures encodes count pictures with one key frame and returns the RTP payloads of each and what it shows.
func regressionPictures(t *testing.T, codec string, count int) (pictures [][][]byte, hashes []string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "pictures")
	args := []string{"-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=160x120:rate=25", "-frames:v", fmt.Sprint(count), "-g", "10000", "-pix_fmt", "yuv420p"}
	if codec == "vp8" {
		args = append(args, "-c:v", "libvpx", "-auto-alt-ref", "0", "-deadline", "realtime", "-f", "ivf", path)
	} else {
		args = append(args, "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-x264-params", "aud=1:scenecut=0", "-f", "h264", path)
	}
	if output, err := exec.CommandContext(t.Context(), "ffmpeg", args...).CombinedOutput(); err != nil {
		t.Fatalf("encode %s: %v: %s", codec, err, output)
	}
	if codec == "vp8" {
		for index, frame := range readIVFFrames(t, path) {
			var picture [][]byte
			for start := 0; start < len(frame); start += 1_000 {
				// A descriptor with a 15-bit picture ID, as browsers send it.
				descriptor := []byte{0x80, 0x80, 0x80 | byte(index>>8), byte(index)}
				if start == 0 {
					descriptor[0] |= 0x10
				}
				picture = append(picture, append(descriptor, frame[start:min(len(frame), start+1_000)]...))
			}
			pictures = append(pictures, picture)
		}
	} else {
		encoded, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		payloader := &codecs.H264Payloader{}
		for unit := range bytes.SplitSeq(encoded, []byte{0, 0, 0, 1, 9}) {
			if len(unit) > 0 {
				pictures = append(pictures, payloader.Payload(1_000, append([]byte{0, 0, 0, 1, 9}, unit...)))
			}
		}
	}
	hashes = pictureHashes(t, path)
	if len(pictures) != count || len(hashes) != count {
		t.Fatalf("encoded %d %s pictures that show %d, want %d", len(pictures), codec, len(hashes), count)
	}
	return pictures, hashes
}

func pictureHashes(t *testing.T, path string) (hashes []string) {
	t.Helper()
	output, err := exec.CommandContext(t.Context(), "ffmpeg", "-hide_banner", "-loglevel", "error", "-i", path, "-map", "0:v:0", "-fps_mode", "passthrough", "-pix_fmt", "yuv420p", "-f", "framemd5", "-").Output()
	if err != nil {
		t.Fatalf("decode %s: %v", path, err)
	}
	for line := range strings.Lines(string(output)) {
		if fields := strings.Split(strings.TrimSpace(line), ","); !strings.HasPrefix(line, "#") && len(fields) > 5 {
			hashes = append(hashes, strings.TrimSpace(fields[5]))
		}
	}
	return hashes
}
