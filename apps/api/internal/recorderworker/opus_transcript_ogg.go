package recorderworker

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math"
	"sync"
)

type opusTranscriptSpanTag struct {
	Version  int        `json:"v"`
	Timebase string     `json:"timebase"`
	Spans    [][3]int64 `json:"spans"`
}

func opusTranscriptSpanTagValue(spans []OpusTranscriptSpan) (string, error) {
	tag := opusTranscriptSpanTag{Version: 1, Timebase: "opus48k", Spans: make([][3]int64, 0, len(spans))}
	for _, span := range spans {
		tag.Spans = append(tag.Spans, [3]int64{span.SourceStartOpusTicks, span.SourceEndOpusTicks, span.PackedStartOpusTicks})
	}
	encoded, err := json.Marshal(tag)
	if err != nil || len(encoded) > opusTranscriptMaximumSpanTag {
		return "", fmt.Errorf("%w: source span tag", errInvalidOpusTranscript)
	}
	return "CHALK_SOURCE_SPANS=" + string(encoded), nil
}

func muxOpusTranscriptOgg(packets []opusTranscriptOutputPacket, spans []OpusTranscriptSpan) ([]byte, error) {
	if len(packets) == 0 || len(spans) == 0 {
		return nil, fmt.Errorf("%w: empty speech batch", errInvalidOpusTranscript)
	}
	spanTag, err := opusTranscriptSpanTagValue(spans)
	if err != nil {
		return nil, err
	}
	const serial = uint32(0x43484b31)
	var output bytes.Buffer
	payloadBytes := 0
	for _, packet := range packets {
		if len(packet.payload) == 0 || len(packet.payload) > 64*1024 {
			return nil, fmt.Errorf("%w: audio packet size", errInvalidOpusTranscript)
		}
		payloadBytes += len(packet.payload)
	}
	output.Grow(payloadBytes + len(packets) + 512 + len(spanTag))

	identification := make([]byte, 19)
	copy(identification, "OpusHead")
	identification[8] = 1
	identification[9] = 1
	binary.LittleEndian.PutUint16(identification[10:12], 0)
	binary.LittleEndian.PutUint32(identification[12:16], opusTranscriptClockRate)
	binary.LittleEndian.PutUint16(identification[16:18], 0)
	identification[18] = 0

	vendor := "chalk-opus-transcript-chunker"
	comments := [][]byte{[]byte(spanTag)}
	tagsLength := 8 + 4 + len(vendor) + 4
	for _, comment := range comments {
		tagsLength += 4 + len(comment)
	}
	tags := make([]byte, tagsLength)
	copy(tags, "OpusTags")
	binary.LittleEndian.PutUint32(tags[8:12], uint32(len(vendor)))
	copy(tags[12:], vendor)
	offset := 12 + len(vendor)
	binary.LittleEndian.PutUint32(tags[offset:offset+4], uint32(len(comments)))
	offset += 4
	for _, comment := range comments {
		binary.LittleEndian.PutUint32(tags[offset:offset+4], uint32(len(comment)))
		offset += 4
		copy(tags[offset:], comment)
		offset += len(comment)
	}

	if err := writeOggStandalonePacketPage(&output, serial, 0, 2, identification); err != nil {
		return nil, err
	}
	if err := writeOggStandalonePacketPage(&output, serial, 1, 0, tags); err != nil {
		return nil, err
	}
	writer := oggAudioPageWriterPool.Get().(*oggAudioPageWriter)
	writer.output = &output
	writer.serial = serial
	writer.sequence = 2
	writer.segments = writer.segments[:0]
	writer.payload = writer.payload[:0]
	writer.pageContinued = false
	writer.granule = 0
	writer.hasCompleted = false
	for _, packet := range packets {
		writer.writePacket(packet.payload, packet.samples)
	}
	writer.finish()
	writer.output = nil
	oggAudioPageWriterPool.Put(writer)
	return output.Bytes(), nil
}

func oggPacketSegments(payloadLength int) ([]byte, error) {
	if payloadLength < 0 || payloadLength > 64*1024 {
		return nil, fmt.Errorf("%w: Ogg packet size", errInvalidOpusTranscript)
	}
	segments := make([]byte, 0, payloadLength/255+1)
	for payloadLength >= 255 {
		segments = append(segments, 255)
		payloadLength -= 255
	}
	segments = append(segments, byte(payloadLength))
	return segments, nil
}

func writeOggStandalonePacketPage(output *bytes.Buffer, serial, sequence uint32, headerType byte, packet []byte) error {
	segments, err := oggPacketSegments(len(packet))
	if err != nil {
		return err
	}
	writeOggPage(output, serial, sequence, headerType, 0, segments, [][]byte{packet})
	return nil
}

var oggAudioPageWriterPool = sync.Pool{New: func() any {
	return &oggAudioPageWriter{segments: make([]byte, 0, 255), payload: make([][]byte, 0, 255)}
}}

type oggAudioPageWriter struct {
	output        *bytes.Buffer
	serial        uint32
	sequence      uint32
	segments      []byte
	payload       [][]byte
	pageContinued bool
	granule       uint64
	hasCompleted  bool
}

func (w *oggAudioPageWriter) writePacket(packet []byte, samples uint64) {
	position := 0
	continued := false
	for len(packet)-position >= 255 {
		w.appendSegment(packet[position:position+255], continued)
		position += 255
		continued = true
	}
	w.appendSegment(packet[position:], continued)
	w.granule += samples
	w.hasCompleted = true
}

func (w *oggAudioPageWriter) appendSegment(payload []byte, continued bool) {
	if len(w.segments) == 255 {
		w.flush(false)
	}
	if len(w.segments) == 0 && continued {
		w.pageContinued = true
	}
	w.segments = append(w.segments, byte(len(payload)))
	w.payload = append(w.payload, payload)
}

func (w *oggAudioPageWriter) finish() {
	if len(w.segments) != 0 {
		w.flush(true)
	}
}

func (w *oggAudioPageWriter) flush(end bool) {
	headerType := byte(0)
	if w.pageContinued {
		headerType |= 1
	}
	if end {
		headerType |= 4
	}
	granule := uint64(math.MaxUint64)
	if w.hasCompleted {
		granule = w.granule
	}
	writeOggPage(w.output, w.serial, w.sequence, headerType, granule, w.segments, w.payload)
	w.sequence++
	w.segments = w.segments[:0]
	w.payload = w.payload[:0]
	w.pageContinued = false
	w.hasCompleted = false
}

func writeOggPage(output *bytes.Buffer, serial, sequence uint32, headerType byte, granule uint64, segments []byte, payload [][]byte) {
	start := output.Len()
	var headerStorage [27 + 255]byte
	header := headerStorage[:27+len(segments)]
	copy(header[0:4], "OggS")
	header[4] = 0
	header[5] = headerType
	binary.LittleEndian.PutUint64(header[6:14], granule)
	binary.LittleEndian.PutUint32(header[14:18], serial)
	binary.LittleEndian.PutUint32(header[18:22], sequence)
	header[26] = byte(len(segments))
	copy(header[27:], segments)
	checksum := oggTranscriptCRCParts(header)
	for _, part := range payload {
		checksum = oggTranscriptCRCContinue(checksum, part)
	}
	output.Write(header)
	for _, part := range payload {
		output.Write(part)
	}
	binary.LittleEndian.PutUint32(output.Bytes()[start+22:start+26], checksum)
}

func oggTranscriptCRCParts(values ...[]byte) uint32 {
	var checksum uint32
	for _, value := range values {
		checksum = oggTranscriptCRCContinue(checksum, value)
	}
	return checksum
}

var oggTranscriptCRCTable = func() [256]uint32 {
	var table [256]uint32
	for index := range table {
		checksum := uint32(index) << 24
		for bit := 0; bit < 8; bit++ {
			if checksum&0x80000000 != 0 {
				checksum = (checksum << 1) ^ 0x04c11db7
			} else {
				checksum <<= 1
			}
		}
		table[index] = checksum
	}
	return table
}()

func oggTranscriptCRCContinue(checksum uint32, value []byte) uint32 {
	for _, octet := range value {
		checksum = (checksum << 8) ^ oggTranscriptCRCTable[byte(checksum>>24)^octet]
	}
	return checksum
}
