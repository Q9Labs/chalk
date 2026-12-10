package protocol

import (
	"encoding/binary"
	"io"
)

func DecodeCaptureTapTrackBegin(payload []byte) (CaptureTapTrackBegin, error) {
	buffer := captureTapBuffer{data: payload}
	tapID, ok := buffer.u32()
	if !ok {
		return CaptureTapTrackBegin{}, buffer.err
	}
	streamID, ok := buffer.u32()
	if !ok {
		return CaptureTapTrackBegin{}, buffer.err
	}
	owner, ok := buffer.text()
	if !ok {
		return CaptureTapTrackBegin{}, buffer.err
	}
	trackName, ok := buffer.text()
	if !ok {
		return CaptureTapTrackBegin{}, buffer.err
	}
	codec, _ := buffer.u8()
	source, _ := buffer.u8()
	kind, _ := buffer.u8()
	layer, _ := buffer.u8()
	payloadType, _ := buffer.u8()
	clockRate, _ := buffer.u32()
	ssrc, _ := buffer.u32()
	if err := buffer.finish(); err != nil {
		return CaptureTapTrackBegin{}, err
	}
	begin := CaptureTapTrackBegin{TapID: tapID, StreamID: streamID, Owner: owner, Track: trackName, Codec: codec, Source: source, Kind: kind, Layer: layer, PayloadType: payloadType, ClockRate: clockRate, SSRC: ssrc}
	if begin.TapID == 0 || begin.StreamID == 0 || begin.ClockRate == 0 || begin.Codec == CaptureTapCodecUnknown {
		return CaptureTapTrackBegin{}, ErrInvalidCaptureTapFrame
	}
	if err := validateCaptureTapSelector(CaptureTapTrackSelector{Owner: begin.Owner, Track: begin.Track, Source: begin.Source, Kind: begin.Kind, Layer: begin.Layer}); err != nil {
		return CaptureTapTrackBegin{}, err
	}
	return begin, nil
}
func EncodeCaptureTapTrackEnd(end CaptureTapTrackEnd) ([]byte, error) {
	if end.TapID == 0 || end.StreamID == 0 || end.Reason == 0 {
		return nil, ErrInvalidCaptureTapFrame
	}
	payload := make([]byte, 9)
	binary.LittleEndian.PutUint32(payload, end.TapID)
	binary.LittleEndian.PutUint32(payload[4:], end.StreamID)
	payload[8] = end.Reason
	return EncodeCaptureTapFrame(CaptureTapFrameTrackEnd, payload)
}
func DecodeCaptureTapTrackEnd(payload []byte) (CaptureTapTrackEnd, error) {
	if len(payload) != 9 {
		return CaptureTapTrackEnd{}, ErrInvalidCaptureTapFrame
	}
	end := CaptureTapTrackEnd{TapID: binary.LittleEndian.Uint32(payload), StreamID: binary.LittleEndian.Uint32(payload[4:]), Reason: payload[8]}
	if end.TapID == 0 || end.StreamID == 0 || end.Reason == 0 {
		return CaptureTapTrackEnd{}, ErrInvalidCaptureTapFrame
	}
	return end, nil
}

// CaptureTapFrameReader reads bounded frames. The returned payload aliases its
// internal buffer and is valid only until the next Read.
type CaptureTapFrameReader struct {
	reader  io.Reader
	header  [captureTapFrameHeader]byte
	payload []byte
}

func NewCaptureTapFrameReader(reader io.Reader) *CaptureTapFrameReader {
	return &CaptureTapFrameReader{reader: reader, payload: make([]byte, CaptureTapMaxFrameBytes)}
}
func (r *CaptureTapFrameReader) Read() (byte, []byte, error) {
	if r == nil || r.reader == nil {
		return 0, nil, ErrInvalidCaptureTapFrame
	}
	if _, err := io.ReadFull(r.reader, r.header[:]); err != nil {
		return 0, nil, err
	}
	frameType, version := r.header[0], r.header[1]
	payloadLen := int(binary.BigEndian.Uint16(r.header[2:]))
	if version != CaptureTapVersion || payloadLen > CaptureTapMaxFrameBytes-captureTapFrameHeader {
		return 0, nil, ErrInvalidCaptureTapFrame
	}
	if len(r.payload) < payloadLen {
		r.payload = make([]byte, payloadLen)
	}
	payload := r.payload[:payloadLen]
	if _, err := io.ReadFull(r.reader, payload); err != nil {
		return 0, nil, err
	}
	return frameType, payload, nil
}

// WriteCaptureTapFrame writes already encoded control frames in order, such as
// every chunk of one start. Media uses CaptureTapWriter instead.
func WriteCaptureTapFrame(writer io.Writer, frames ...[]byte) error {
	for _, frame := range frames {
		if len(frame) < captureTapFrameHeader || len(frame) > CaptureTapMaxFrameBytes {
			return ErrInvalidCaptureTapFrame
		}
		for len(frame) > 0 {
			n, err := writer.Write(frame)
			if err != nil {
				return err
			}
			frame = frame[n:]
		}
	}
	return nil
}
