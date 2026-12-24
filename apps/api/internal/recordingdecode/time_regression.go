package recordingdecode

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"

	"github.com/pion/rtp/codecs"
	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
	"github.com/q9labs/chalk/apps/api/internal/recordingpresentation"
)

// A stored packet can say a time that its track has already filled: the network swapped a microphone's first two
// packets, or the sender's clock jumped back. That is no reason to refuse a class. A sound is left out, because two
// sounds cannot share a moment. A picture is kept and shown right after the one before it, because every later picture
// needs it until the next key frame. When the times stay behind, the clock has jumped, and the track goes on from there.

// lastingJump is how many packets of sound, or pictures, in a row have to be behind before the clock has jumped back.
const lastingJump = 5

// heldPictureTicks separates pictures that went back in time, so that none replaces another.
const heldPictureTicks = 1

// timeRegressions places what one track holds, and counts what went back in time.
type timeRegressions struct {
	packets   int // of the whole track
	regressed int // of these, left out or held
	spans     []visibleSpan

	offset        uint64 // how far the clock is behind since it jumped
	behind        int    // sounds or pictures in a row that found no place
	first, filled uint64 // the time of the first of them, and up to where the track was filled then
	jumps         int
	furthest      uint64

	stoodAt     uint64 // the last time behind that a sound or picture had
	stood       int    // how many in a row had it
	beforeStart bool
}

// place returns where something with the time at belongs in a track that is filled up to reached. It reports false when
// that time is filled and the clock has not jumped, as far as is known yet.
func (r *timeRegressions) place(at, reached uint64) (uint64, bool) {
	if at >= reached {
		r.offset, r.behind = 0, 0
		return at, true
	}
	r.stand(at)
	if at+r.offset >= reached {
		r.behind = 0
		return at + r.offset, true
	}
	if r.behind == 0 {
		r.first, r.filled = at, reached
	}
	r.behind++
	if r.behind < lastingJump {
		return reached, false
	}
	if r.behind == lastingJump {
		r.jumps++
	}
	// The first one behind belongs where the track was filled then. A clock that stands still falls behind that.
	r.offset = max(r.filled-r.first, reached-at)
	r.furthest = max(r.furthest, r.offset)
	return at + r.offset, true
}

// stand counts sounds or pictures behind that say the same time. The recorder stores no time before the start, so a
// clock that jumped back to before it stands still there. No other clock does.
func (r *timeRegressions) stand(at uint64) {
	if at != r.stoodAt {
		r.stoodAt, r.stood = at, 0
	}
	r.stood++
	r.beforeStart = r.beforeStart || r.stood >= lastingJump
}

// count adds one packet with the time at. One that is out of place starts before reached, up to where the track is filled.
func (r *timeRegressions) count(at, reached, rate uint64, inPlace bool) {
	r.packets++
	if inPlace {
		return
	}
	r.regressed++
	// Spans less than a second apart are one, so that no recording has more of them than an index may hold. None starts
	// earlier than that before its end, because a clock that jumped far back says nothing about the minutes in between.
	const together = 1_000
	end := ticksToMillisecondsCeil(reached, rate)
	start := max(ticksToMillisecondsFloor(at, rate), end-together)
	if last := len(r.spans) - 1; last >= 0 && start <= r.spans[last].end+together {
		r.spans[last].start, r.spans[last].end = min(r.spans[last].start, start), max(r.spans[last].end, end)
	} else {
		r.spans = append(r.spans, visibleSpan{start: start, end: end})
	}
}

// report logs what went back in state's track and returns it for the index.
func (r *timeRegressions) report(ctx context.Context, recordingID string, state *sourceState) []Discontinuity {
	r.log(ctx, "file", recordingID, state.presentation)
	discontinuities := make([]Discontinuity, len(r.spans))
	for i, span := range r.spans {
		discontinuities[i] = sourceDiscontinuity(state, span.start, span.end, "timestamp_regression")
	}
	return discontinuities
}

// log says once per track and output how many of its packets went back in time. More than one in a hundred means the
// track itself is broken, although its recording is finished.
func (r *timeRegressions) log(ctx context.Context, output, recordingID string, source recordingpresentation.MediaSource) {
	if r.regressed == 0 {
		return
	}
	level, rate := slog.LevelWarn, opusClockRate
	if r.regressed*100 > r.packets {
		level = slog.LevelError
	}
	if mediaKindIsVideo(source.Kind) {
		rate = videoClockRate
	}
	slog.Log(ctx, level, "a track's stored time went back; its recording goes on without refusing it",
		"event", "recording.track_time_regressed", "output", output, "recording_id", recordingID, "source_id", source.SourceID, "kind", string(source.Kind),
		"packets", r.packets, "regressed_packets", r.regressed, "clock_jumps", r.jumps, "furthest_jump_ms", ticksToMillisecondsFloor(r.furthest, rate),
		"jumped_before_start", r.beforeStart)
}

// SoundOrder gives each packet of one microphone its place in the recording.
type SoundOrder struct {
	source      recordingpresentation.MediaSource
	regressions timeRegressions
	filled      uint64
	limit       uint64
}

func NewSoundOrder(source recordingpresentation.MediaSource, durationMS int64) *SoundOrder {
	return &SoundOrder{source: source, limit: uint64(durationMS) * opusClockRate / 1_000}
}

// Place returns the packet with the time it belongs at. A packet that is left out comes back without its sound, so that
// its sequence number does not look lost.
func (o *SoundOrder) Place(packet recordingbundle.RTPPacket) recordingbundle.RTPPacket {
	samples, err := recordingbundle.OpusPacketSamples(packet.Payload)
	if len(packet.Payload) == 0 || err != nil {
		return packet // whoever decodes the sound reports a broken packet
	}
	at := uint64(packet.Timestamp)
	placed, fits := o.regressions.place(at, o.filled)
	o.regressions.count(at, o.filled, opusClockRate, fits)
	if !fits || placed > at && placed >= o.limit {
		packet.Payload = nil
		return packet
	}
	packet.Timestamp, o.filled = uint32(placed), placed+samples
	return packet
}

// Log says once what went back in time for the transcript, which has no index.
func (o *SoundOrder) Log(ctx context.Context, recordingID string) {
	o.regressions.log(ctx, "transcript", recordingID, o.source)
}

// pictureClock moves pictures that go back in time.
type pictureClock struct {
	regressions *timeRegressions
	limit       uint32 // the last time that belongs to the recording
	stored      uint32 // the last picture's own time
	placed      uint32 // where it was put
	ended       bool   // whether its last packet was seen
	inPlace     bool   // whether that is the place its clock gives, and not one it is held at
	ssrc        uint32
	id          vp8PictureID
}

// next returns where a packet's picture belongs. A VP8 stream may repeat old pictures or carry another layer, whose
// times are rightly behind and which the decoder sorts out later. Only a picture whose ID says it is newer went back.
func (c *pictureClock) next(packet recordingbundle.RTPPacket, vp8 bool) uint32 {
	if !vp8 {
		return c.nextH264(packet)
	}
	var descriptor codecs.VP8Packet
	if _, err := descriptor.Unmarshal(packet.Payload); err != nil {
		return packet.Timestamp
	}
	id := vp8PictureIDFromPayload(descriptor, packet.Payload)
	if id == c.id && packet.Timestamp == c.stored && packet.SSRC == c.ssrc {
		return c.placed
	}
	// A 7-bit ID comes round again within seconds, so it proves nothing. Some pictures in between may be lost.
	const lostPictures = 64
	ahead := (id.value - c.id.value) & id.mask
	if packet.SSRC == c.ssrc && id.mask == 0x7fff && id.mask == c.id.mask && ahead > 0 && ahead <= lostPictures {
		c.move(packet.Timestamp)
	} else {
		placed := packet.Timestamp
		if placed < c.placed && c.regressions.offset > 0 {
			placed = uint32(min(uint64(placed)+c.regressions.offset, uint64(c.limit)))
		}
		c.stored, c.placed, c.inPlace = packet.Timestamp, placed, true
	}
	c.ssrc, c.id = packet.SSRC, id
	return c.placed
}

// nextH264 knows a picture by its time only.
func (c *pictureClock) nextH264(packet recordingbundle.RTPPacket) uint32 {
	if packet.Timestamp != c.stored {
		c.move(packet.Timestamp)
	} else if c.ended && c.stored < c.placed {
		c.regressions.stand(uint64(c.stored)) // another picture at the same time
	}
	c.ended = packet.Marker
	return c.placed
}

// move puts a picture with this time at its place after the last one, or right behind it.
func (c *pictureClock) move(timestamp uint32) {
	placed, inPlace := c.regressions.place(uint64(timestamp), uint64(c.placed)+heldPictureTicks)
	if placed > uint64(timestamp) {
		placed = max(uint64(c.placed), min(placed, uint64(c.limit)))
	}
	c.stored, c.placed, c.inPlace = timestamp, uint32(placed), inPlace
}

// keepPictureOrder rewrites the times in state's spool so that no picture goes back.
func keepPictureOrder(ctx context.Context, state *sourceState, vp8 bool, durationMS int64) (resultErr error) {
	spool, err := os.OpenFile(state.spoolPath, os.O_RDWR, 0)
	if err != nil {
		return fmt.Errorf("open RTP spool: %w", err)
	}
	defer func() {
		resultErr = errors.Join(resultErr, closeFileWithContext(spool, "close RTP spool"))
	}()
	clock := pictureClock{regressions: &state.regressions, limit: uint32(uint64(durationMS) * videoClockRate / 1_000), inPlace: true}
	reader := bufio.NewReaderSize(spool, 64<<10)
	for offset := int64(0); ; {
		if err := ctx.Err(); err != nil {
			return err
		}
		packet, err := readSpoolPacket(reader)
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("read RTP spool: %w", err)
		}
		if len(packet.Payload) > 0 {
			placed := clock.next(packet, vp8)
			state.regressions.count(uint64(packet.Timestamp), uint64(placed), videoClockRate, clock.inPlace)
			if placed != packet.Timestamp {
				if _, err := spool.WriteAt(binary.BigEndian.AppendUint32(nil, placed), offset+spoolTimestampOffset); err != nil {
					return fmt.Errorf("rewrite RTP spool: %w", err)
				}
			}
		}
		offset += int64(spoolRecordHeaderBytes + len(packet.Payload))
	}
}
