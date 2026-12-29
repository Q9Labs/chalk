package recordingdecode

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strconv"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4/pkg/media/oggwriter"

	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
)

// opusDTXBridgeTicks is the longest timestamp gap, with no packet missing, that decodes
// as concealed audio inside one segment. Opus DTX sends a packet at least every 400 ms
// while nobody speaks, so its silence stays one segment with no discontinuity, while a
// longer gap, such as a publisher the SFU paused, is still a source gap of its own.
const opusDTXBridgeTicks = opusClockRate

// concealOpusGap writes TOC-only Opus frames that cover from to to, so the segment's
// decoded audio keeps its length across DTX silence. It reports false, and writes
// nothing, when the gap is not a whole number of Opus frames.
func concealOpusGap(writer *oggwriter.OggWriter, next recordingbundle.RTPPacket, from, to uint64) (bool, error) {
	frames, ok := recordingbundle.OpusConcealment(int64(to - from))
	if !ok {
		return false, nil
	}
	at := from
	for _, frame := range frames {
		filler := rtp.Packet{Header: rtp.Header{Version: 2, Timestamp: uint32(at), SSRC: next.SSRC, PayloadType: next.PayloadType}, Payload: frame.Payload}
		if err := writer.WriteRTP(&filler); err != nil {
			return false, fmt.Errorf("%w: write Opus concealment: %v", ErrDecode, err)
		}
		at += uint64(frame.Samples)
	}
	return true, nil
}

// placeOpusSegments decodes each segment and writes its PCM into output at the segment's
// own timestamp, so the silence between segments stays where it was.
func placeOpusSegments(ctx context.Context, runner CommandRunner, ffmpegPath, segmentDirectory string, output *os.File, segments []audioSegment, channels int, startMS, endMS, samplesPerChannel int64) error {
	frameBytes := int64(channels) * 2
	for index, segment := range segments {
		pcmPath := filepath.Join(segmentDirectory, "segment-"+strconv.Itoa(index)+".pcm")
		if err := runFFmpeg(ctx, runner, ffmpegPath,
			"-hide_banner", "-nostdin", "-y", "-loglevel", "error",
			"-i", segment.oggPath, "-map", "0:a:0", "-ac", strconv.Itoa(channels), "-ar", "48000",
			"-c:a", "pcm_s16le", "-f", "s16le", pcmPath,
		); err != nil {
			return err
		}
		segmentStartMS := ticksToMillisecondsFloor(segment.startTicks, opusClockRate)
		offsetSamples := int64(segment.startTicks) - startMS*int64(opusClockRate)/1_000
		maximumSamples := int64(segment.endTicks - segment.startTicks)
		if segmentStartMS >= endMS || offsetSamples >= samplesPerChannel {
			continue
		}
		if maximum := samplesPerChannel - offsetSamples; maximumSamples > maximum {
			maximumSamples = maximum
		}
		if err := copyPCM(output, pcmPath, wavHeaderBytes+offsetSamples*frameBytes, maximumSamples*frameBytes); err != nil {
			return err
		}
	}
	return nil
}
