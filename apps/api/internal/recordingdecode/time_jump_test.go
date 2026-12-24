package recordingdecode

import (
	"bytes"
	"fmt"
	"log/slog"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
	"github.com/q9labs/chalk/apps/api/internal/recordingpresentation"
)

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
