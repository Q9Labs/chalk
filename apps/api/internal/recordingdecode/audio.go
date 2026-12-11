package recordingdecode

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4/pkg/media/oggwriter"
	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
)

const opusClockRate uint64 = 48_000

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

type audioSegment struct {
	oggPath    string
	startTicks uint64
	endTicks   uint64
}

func decodeOpusSource(ctx context.Context, runner CommandRunner, ffmpegPath, workspace, mediaDirectory string, state *sourceState, durationMS int64) (result Source, resultDiscontinuities []Discontinuity, resultErr error) {
	if state.presentation.Kind != "microphone" {
		return Source{}, nil, fmt.Errorf("%w: Opus source is not a microphone", ErrDecode)
	}
	segmentDirectory := filepath.Join(workspace, ".audio-"+state.presentation.SourceID)
	if err := os.Mkdir(segmentDirectory, 0o700); err != nil {
		return Source{}, nil, fmt.Errorf("create Opus segment directory: %w", err)
	}
	defer func() {
		resultErr = errors.Join(resultErr, removeAllWithContext(segmentDirectory, "remove Opus segment workspace"))
	}()

	var segments []audioSegment
	var writer *oggwriter.OggWriter
	var current audioSegment
	var previousSequence uint64
	var previousEnd uint64
	var previousSSRC uint32
	var started bool
	var pendingPacketLoss bool
	closeSegment := func() error {
		if writer == nil {
			return nil
		}
		closing := writer
		writer = nil
		if err := closing.Close(); err != nil {
			return fmt.Errorf("close Opus segment: %w", err)
		}
		if err := patchOggPreSkip(current.oggPath); err != nil {
			return err
		}
		segments = append(segments, current)
		return nil
	}
	startSegment := func(packet recordingbundle.RTPPacket, endTicks uint64) error {
		current = audioSegment{
			oggPath:    filepath.Join(segmentDirectory, "segment-"+strconv.Itoa(len(segments))+".ogg"),
			startTicks: uint64(packet.Timestamp), endTicks: endTicks,
		}
		var err error
		writer, err = oggwriter.New(current.oggPath, uint32(opusClockRate), 1)
		if err != nil {
			return fmt.Errorf("create Opus segment: %w", err)
		}
		return nil
	}
	err := readSpool(state.spoolPath, withinPresentation(opusClockRate, durationMS, func(packet recordingbundle.RTPPacket) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		lost := started && (packet.ExtendedSequenceNumber != previousSequence+1 || packet.SSRC != previousSSRC)
		if len(packet.Payload) == 0 {
			// Empty RTP probes consume sequence numbers, not audio samples. Keep
			// the last audio end timestamp so DTX gaps still become silence.
			pendingPacketLoss = pendingPacketLoss || lost
			previousSequence, previousSSRC = packet.ExtendedSequenceNumber, packet.SSRC
			return nil
		}
		lost = lost || pendingPacketLoss
		samples, err := recordingbundle.OpusPacketSamples(packet.Payload)
		if err != nil {
			return fmt.Errorf("%w: Opus packet: %v", ErrDecode, err)
		}
		startTicks := uint64(packet.Timestamp)
		endTicks := startTicks + samples
		if endTicks < startTicks {
			return fmt.Errorf("%w: Opus timestamp overflow", ErrDecode)
		}
		if started && !lost && startTicks > previousEnd && startTicks-previousEnd <= opusDTXBridgeTicks {
			bridged, err := concealOpusGap(writer, packet, previousEnd, startTicks)
			if err != nil {
				return err
			}
			if bridged {
				previousEnd = startTicks
			}
		}
		newSegment := !started || lost || startTicks != previousEnd
		if started && startTicks < previousEnd {
			return fmt.Errorf("%w: overlapping Opus timestamps", ErrDecode)
		}
		if newSegment {
			if err := closeSegment(); err != nil {
				return err
			}
			if started && startTicks > previousEnd {
				reason := "source_gap"
				if lost {
					reason = "packet_loss"
				}
				resultDiscontinuities = append(resultDiscontinuities, sourceDiscontinuity(state,
					ticksToMillisecondsFloor(previousEnd, opusClockRate), ticksToMillisecondsCeil(startTicks, opusClockRate), reason))
			}
			if err := startSegment(packet, endTicks); err != nil {
				return err
			}
		}
		rtpPacket := rtp.Packet{Header: rtp.Header{
			Version: 2, SequenceNumber: packet.SequenceNumber, Timestamp: packet.Timestamp,
			SSRC: packet.SSRC, PayloadType: packet.PayloadType, Marker: packet.Marker,
		}, Payload: packet.Payload}
		if err := writer.WriteRTP(&rtpPacket); err != nil {
			return fmt.Errorf("%w: write Opus RTP: %v", ErrDecode, err)
		}
		current.endTicks = endTicks
		previousSequence, previousEnd, previousSSRC = packet.ExtendedSequenceNumber, endTicks, packet.SSRC
		started = true
		pendingPacketLoss = false
		return nil
	}))
	if err != nil {
		if writer != nil {
			closing := writer
			writer = nil
			if closeErr := closing.Close(); closeErr != nil {
				err = errors.Join(err, fmt.Errorf("close Opus segment after decode failure: %w", closeErr))
			}
		}
		return Source{}, nil, err
	}
	if err := closeSegment(); err != nil {
		return Source{}, nil, err
	}
	if len(segments) == 0 {
		return Source{}, nil, nil
	}

	startMS := ticksToMillisecondsFloor(segments[0].startTicks, opusClockRate)
	endMS := ticksToMillisecondsCeil(segments[len(segments)-1].endTicks, opusClockRate)
	if endMS > durationMS {
		endMS = durationMS
	}
	if endMS <= startMS {
		return Source{}, nil, fmt.Errorf("%w: microphone interval is empty", ErrDecode)
	}
	relativePath := filepath.Join("media", state.presentation.SourceID+".wav")
	outputPath := filepath.Join(mediaDirectory, state.presentation.SourceID+".wav")
	samplesPerChannel := (endMS - startMS) * int64(opusClockRate) / 1_000
	if err := createSilentWAV(outputPath, int(opusClockRate), 1, samplesPerChannel); err != nil {
		return Source{}, nil, err
	}
	output, err := os.OpenFile(outputPath, os.O_RDWR, 0)
	if err != nil {
		return Source{}, nil, fmt.Errorf("open microphone WAV: %w", err)
	}
	closeOutput := func() error {
		if output == nil {
			return nil
		}
		closing := output
		output = nil
		return closeFileWithContext(closing, "close microphone WAV")
	}
	defer func() {
		resultErr = errors.Join(resultErr, closeOutput())
	}()
	if err := placeOpusSegments(ctx, runner, ffmpegPath, segmentDirectory, output, segments, startMS, endMS, samplesPerChannel); err != nil {
		return Source{}, nil, err
	}
	if err := output.Sync(); err != nil {
		return Source{}, nil, fmt.Errorf("sync microphone WAV: %w", err)
	}
	if err := closeOutput(); err != nil {
		return Source{}, nil, err
	}
	byteSize, checksum, err := fileFacts(outputPath)
	if err != nil {
		return Source{}, nil, fmt.Errorf("hash microphone WAV: %w", err)
	}
	source := sourceValue(state, "pcm_s16le", "wav", "audio/wav", relativePath, startMS, endMS, byteSize, checksum)
	sampleRate, channels := int(opusClockRate), 1
	source.SampleRateHz, source.Channels = &sampleRate, &channels
	return source, resultDiscontinuities, nil
}

// placeOpusSegments decodes each segment and writes its PCM into output at the segment's
// own timestamp, so the silence between segments stays where it was.
func placeOpusSegments(ctx context.Context, runner CommandRunner, ffmpegPath, segmentDirectory string, output *os.File, segments []audioSegment, startMS, endMS, samplesPerChannel int64) error {
	for index, segment := range segments {
		pcmPath := filepath.Join(segmentDirectory, "segment-"+strconv.Itoa(index)+".pcm")
		if err := runFFmpeg(ctx, runner, ffmpegPath,
			"-hide_banner", "-nostdin", "-y", "-loglevel", "error",
			"-i", segment.oggPath, "-map", "0:a:0", "-ac", "1", "-ar", "48000",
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
		if err := copyPCM(output, pcmPath, wavHeaderBytes+offsetSamples*2, maximumSamples*2); err != nil {
			return err
		}
	}
	return nil
}

func copyPCM(output *os.File, inputPath string, outputOffset, maximumBytes int64) (resultErr error) {
	input, err := os.Open(inputPath)
	if err != nil {
		return fmt.Errorf("open decoded PCM: %w", err)
	}
	defer func() {
		resultErr = errors.Join(resultErr, closeFileWithContext(input, "close decoded PCM"))
	}()
	info, err := input.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size()%2 != 0 {
		return fmt.Errorf("%w: decoded PCM is invalid", ErrDecode)
	}
	copyBytes := info.Size()
	if copyBytes > maximumBytes {
		copyBytes = maximumBytes
	}
	section := io.NewOffsetWriter(output, outputOffset)
	if copied, err := io.CopyN(section, input, copyBytes); err != nil || copied != copyBytes {
		return fmt.Errorf("copy decoded PCM: %w", err)
	}
	return nil
}

func patchOggPreSkip(path string) (resultErr error) {
	file, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		return fmt.Errorf("open Ogg header: %w", err)
	}
	defer func() {
		resultErr = errors.Join(resultErr, closeFileWithContext(file, "close Ogg header"))
	}()
	var fixedHeader [27]byte
	if _, err := io.ReadFull(file, fixedHeader[:]); err != nil || string(fixedHeader[0:4]) != "OggS" {
		return fmt.Errorf("%w: invalid Ogg header", ErrDecode)
	}
	segmentCount := int(fixedHeader[26])
	segmentTable := make([]byte, segmentCount)
	if _, err := io.ReadFull(file, segmentTable); err != nil {
		return fmt.Errorf("%w: invalid Ogg segment table", ErrDecode)
	}
	payloadBytes := 0
	for _, size := range segmentTable {
		payloadBytes += int(size)
	}
	page := make([]byte, 27+segmentCount+payloadBytes)
	copy(page, fixedHeader[:])
	copy(page[27:], segmentTable)
	if _, err := io.ReadFull(file, page[27+segmentCount:]); err != nil {
		return fmt.Errorf("%w: invalid Ogg ID page", ErrDecode)
	}
	payloadOffset := 27 + segmentCount
	if payloadBytes < 19 || string(page[payloadOffset:payloadOffset+8]) != "OpusHead" {
		return fmt.Errorf("%w: missing Ogg OpusHead", ErrDecode)
	}
	binary.LittleEndian.PutUint16(page[payloadOffset+10:payloadOffset+12], 0)
	for index := 22; index < 26; index++ {
		page[index] = 0
	}
	binary.LittleEndian.PutUint32(page[22:26], oggCRC(page))
	if _, err := file.WriteAt(page, 0); err != nil {
		return fmt.Errorf("rewrite Ogg pre-skip: %w", err)
	}
	return nil
}

func oggCRC(value []byte) uint32 {
	var checksum uint32
	for _, octet := range value {
		checksum ^= uint32(octet) << 24
		for bit := 0; bit < 8; bit++ {
			if checksum&0x80000000 != 0 {
				checksum = (checksum << 1) ^ 0x04c11db7
			} else {
				checksum <<= 1
			}
		}
	}
	return checksum
}
