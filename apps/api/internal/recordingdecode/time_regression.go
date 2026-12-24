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
// packets, or the sender's clock jumped back. One such packet is no reason to refuse a class. A sound is left out,
// because two sounds cannot share a moment. A picture is kept and shown right after the one before it, because every
// later picture needs it until the next key frame.

// timeRegressions counts the packets of one track that went back in time, and where.
type timeRegressions struct {
	packets   int // of the whole track
	regressed int
	spans     []visibleSpan
}

// goesBack counts one packet and reports whether it starts before reached, up to where the track is filled.
func (r *timeRegressions) goesBack(at, reached, rate uint64) bool {
	r.packets++
	if at >= reached {
		return false
	}
	r.regressed++
	// Spans less than a second apart are one, so that no recording has more of them than an index may hold.
	const together = 1_000
	start, end := ticksToMillisecondsFloor(at, rate), ticksToMillisecondsCeil(reached, rate)
	if last := len(r.spans) - 1; last >= 0 && start <= r.spans[last].end+together {
		r.spans[last].start, r.spans[last].end = min(r.spans[last].start, start), max(r.spans[last].end, end)
	} else {
		r.spans = append(r.spans, visibleSpan{start: start, end: end})
	}
	return true
}

// reportRegressions logs what went back in state's track and returns it for the index.
func reportRegressions(ctx context.Context, recordingID string, state *sourceState) []Discontinuity {
	LogTimeRegressions(ctx, "file", recordingID, state.presentation, state.regressions.packets, state.regressions.regressed)
	discontinuities := make([]Discontinuity, len(state.regressions.spans))
	for i, span := range state.regressions.spans {
		discontinuities[i] = sourceDiscontinuity(state, span.start, span.end, "timestamp_regression")
	}
	return discontinuities
}

// LogTimeRegressions says once per track and output how many of its packets went back in time. More than one in a
// hundred means the track itself is broken, although its recording is finished.
func LogTimeRegressions(ctx context.Context, output, recordingID string, source recordingpresentation.MediaSource, packets, regressed int) {
	if regressed == 0 {
		return
	}
	level := slog.LevelWarn
	if regressed*100 > packets {
		level = slog.LevelError
	}
	slog.Log(ctx, level, "a track's stored time went back; its recording goes on without refusing it",
		"event", "recording.track_time_regressed", "output", output, "recording_id", recordingID, "source_id", source.SourceID, "kind", string(source.Kind),
		"packets", packets, "regressed_packets", regressed)
}

// pictureClock moves pictures that go back in time to one tick after the picture before them.
type pictureClock struct {
	stored uint32 // the last picture's own time
	placed uint32 // where it was put
	id     vp8PictureID
}

// next returns where a packet's picture belongs. A VP8 stream may repeat old pictures or carry another layer, whose
// times are rightly behind and which the decoder sorts out later. Only the picture that its ID says comes next went back.
func (c *pictureClock) next(packet recordingbundle.RTPPacket, vp8 bool, limit uint32) uint32 {
	if !vp8 {
		if packet.Timestamp != c.stored {
			c.stored, c.placed = packet.Timestamp, c.after(packet.Timestamp, limit)
		}
		return c.placed
	}
	var descriptor codecs.VP8Packet
	if _, err := descriptor.Unmarshal(packet.Payload); err != nil {
		return packet.Timestamp
	}
	id := vp8PictureIDFromPayload(descriptor, packet.Payload)
	if id == c.id && packet.Timestamp == c.stored {
		return c.placed
	}
	// A 7-bit ID comes round again within seconds, so it proves nothing.
	placed := packet.Timestamp
	if id.mask == 0x7fff && id.follows(c.id) {
		placed = c.after(placed, limit)
	}
	c.stored, c.placed, c.id = packet.Timestamp, placed, id
	return placed
}

// after returns timestamp, or the time right after the last picture when timestamp is not later. limit is the last time
// that belongs to the recording.
func (c *pictureClock) after(timestamp, limit uint32) uint32 {
	if timestamp > c.placed {
		return timestamp
	}
	return max(c.placed, min(c.placed+heldPictureTicks, limit))
}

// heldPictureTicks separates pictures that went back in time, so that none replaces another.
const heldPictureTicks = 1

// keepPictureOrder rewrites the times in state's spool so that no picture goes back.
func keepPictureOrder(ctx context.Context, state *sourceState, vp8 bool, durationMS int64) (resultErr error) {
	spool, err := os.OpenFile(state.spoolPath, os.O_RDWR, 0)
	if err != nil {
		return fmt.Errorf("open RTP spool: %w", err)
	}
	defer func() {
		resultErr = errors.Join(resultErr, closeFileWithContext(spool, "close RTP spool"))
	}()
	var clock pictureClock
	reader, limit := bufio.NewReaderSize(spool, 64<<10), uint32(uint64(durationMS)*videoClockRate/1_000)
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
			placed := clock.next(packet, vp8, limit)
			if state.regressions.goesBack(uint64(packet.Timestamp), uint64(placed), videoClockRate) {
				if _, err := spool.WriteAt(binary.BigEndian.AppendUint32(nil, placed), offset+spoolTimestampOffset); err != nil {
					return fmt.Errorf("rewrite RTP spool: %w", err)
				}
			}
		}
		offset += int64(spoolRecordHeaderBytes + len(packet.Payload))
	}
}
