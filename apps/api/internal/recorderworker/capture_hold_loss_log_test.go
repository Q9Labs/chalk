package recorderworker

import (
	"bufio"
	"bytes"
	"encoding/json"
	"log/slog"
	"testing"
	"time"
)

type roomLossLine struct {
	Event   string    `json:"event"`
	MID     string    `json:"mid"`
	Kind    string    `json:"kind"`
	Packets int       `json:"packets"`
	Reason  string    `json:"reason"`
	Since   time.Time `json:"since"`
}

// recordRoomLosses returns the lines about media dropped for want of room that are logged from now on.
func recordRoomLosses(t *testing.T) func() []roomLossLine {
	t.Helper()
	var log bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&log, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })
	return func() (lines []roomLossLine) {
		for scanner := bufio.NewScanner(bytes.NewReader(log.Bytes())); scanner.Scan(); {
			var line roomLossLine
			if json.Unmarshal(scanner.Bytes(), &line) == nil && line.Event == "recording.capture_room_lost_packets" {
				lines = append(lines, line)
			}
		}
		return lines
	}
}

func TestALossForWantOfRoomIsLoggedOnceItEnds(t *testing.T) {
	logged := recordRoomLosses(t)
	hold := newHoldInRoom()
	hold.fillTo(900)
	first := hold.at.Add(20 * time.Millisecond)
	for range 100 { // 2 seconds
		hold.send(t, hold.camera, vp8Delta)
	}
	if lines := logged(); len(lines) != 0 {
		t.Fatalf("logged %+v while the loss went on", lines)
	}
	hold.fillTo(100)
	for range 3 {
		hold.send(t, hold.camera, vp8Key)
	}
	lines := logged()
	if len(lines) != 1 || lines[0].Packets != 100 || lines[0].MID != "7" || lines[0].Kind != "video" || lines[0].Reason != "room_full" || !lines[0].Since.Equal(first) {
		t.Fatalf("logged %+v, want one line for 100 packets of video on MID 7 since %s", lines, first)
	}
	hold.close()
	if again := logged(); len(again) != 1 {
		t.Fatalf("logged %+v, want the loss once", again)
	}
}

// Video that came back can be given up for sound later, and it carries the count of the loss before it.
func TestEveryPacketLostForWantOfRoomIsLoggedOnce(t *testing.T) {
	logged := recordRoomLosses(t)
	hold := newHoldInRoom()
	hold.fillTo(900)
	for range 100 {
		hold.send(t, hold.camera, vp8Delta)
	}
	hold.fillTo(100)
	hold.send(t, hold.camera, vp8Key)
	hold.giveUpVideo(heldMediaOverhead)
	hold.fillTo(1_000)
	for range 7 {
		hold.send(t, hold.microphone, nil)
	}
	hold.close()
	lost := map[string]int{}
	for _, line := range logged() {
		lost[line.Kind] += line.Packets
	}
	if lost["video"] != 101 || lost["audio"] != 7 {
		t.Fatalf("logged %v lost packets, want 101 of video and 7 of audio", lost)
	}
}

// Room that comes and goes by the packet must not log a line for each.
func TestShortLossesShareALine(t *testing.T) {
	logged := recordRoomLosses(t)
	hold := newHoldInRoom()
	for range 100 { // 4 seconds
		hold.fillTo(1_000)
		hold.send(t, hold.microphone, nil)
		hold.fillTo(900)
		hold.send(t, hold.microphone, nil)
	}
	hold.close()
	packets := 0
	lines := logged()
	for _, line := range lines {
		packets += line.Packets
	}
	if packets != 100 || len(lines) > 5 {
		t.Fatalf("logged %d packets in %d lines, want 100 in at most one line a second", packets, len(lines))
	}
}
