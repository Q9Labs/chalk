package protocol

import (
	"encoding/binary"
	"errors"
)

const CaptureTapVersion = 1
const (
	CaptureTapFrameStart    byte = 1 // recorder -> SFU
	CaptureTapFrameStop     byte = 2 // recorder -> SFU
	CaptureTapFrameKeyframe byte = 3 // recorder -> SFU

	CaptureTapFrameTrackBegin byte = 64 // SFU -> recorder
	CaptureTapFrameMedia      byte = 65 // SFU -> recorder
	CaptureTapFrameTrackEnd   byte = 66 // SFU -> recorder
)
const (
	CaptureTapSourceUnknown     byte = 0
	CaptureTapSourceMicrophone  byte = 1
	CaptureTapSourceCamera      byte = 2
	CaptureTapSourceScreen      byte = 3
	CaptureTapSourceScreenAudio byte = 4
)
const (
	CaptureTapKindUnknown byte = 0
	CaptureTapKindAudio   byte = 1
	CaptureTapKindVideo   byte = 2
)
const (
	CaptureTapLayerAuto   byte = 0
	CaptureTapLayerHigh   byte = 1
	CaptureTapLayerMedium byte = 2
	CaptureTapLayerLow    byte = 3
)
const (
	CaptureTapCodecUnknown byte = 0
	CaptureTapCodecOpus    byte = 1
	CaptureTapCodecVP8     byte = 2
	CaptureTapCodecVP9     byte = 3
	CaptureTapCodecH264    byte = 4
)
const (
	CaptureTapMediaMarker        byte = 1 << 0
	CaptureTapMediaHasAudioLevel byte = 1 << 1
	CaptureTapMediaKeyframe      byte = 1 << 2
)
const (
	// CaptureTapMaxRTPPayload is the largest RTP payload the tap carries. It is
	// the same UDP-sized payload bound as the SFU's ingress reader.
	CaptureTapMaxRTPPayload = 1500
	// captureTapMediaFixedPayload is the media frame payload before the RTP payload.
	captureTapMediaFixedPayload = 39
	// CaptureTapMaxFrameBytes bounds one framed message, including its header.
	CaptureTapMaxFrameBytes = 4 + captureTapMediaFixedPayload + CaptureTapMaxRTPPayload
	captureTapFrameHeader   = 4
	captureTapMaxText       = 512
	captureTapMaxTracks     = 1024
)

var (
	ErrInvalidCaptureTapFrame  = errors.New("invalid capture tap frame")
	ErrCaptureTapFrameTooLarge = errors.New("capture tap frame too large")
)

// CaptureTapTrackSelector names one publisher track the recorder wants. Owner
// and Track are the provider references already used by capture pull: the
// publisher session ID and the publication's track name.
type CaptureTapTrackSelector struct {
	Owner  string
	Track  string
	Source byte
	Kind   byte
	Layer  byte
}
type CaptureTapStart struct {
	TapID     uint32
	TenantID  string
	EpisodeID string
	Tracks    []CaptureTapTrackSelector
}
type CaptureTapStop struct {
	TapID uint32
}
type CaptureTapKeyframeRequest struct {
	TapID    uint32
	StreamID uint32
}
type CaptureTapTrackBegin struct {
	TapID       uint32
	StreamID    uint32
	Owner       string
	Track       string
	Codec       byte
	Source      byte
	Kind        byte
	Layer       byte
	PayloadType uint8
	ClockRate   uint32
	SSRC        uint32
}
type CaptureTapTrackEnd struct {
	TapID    uint32
	StreamID uint32
	Reason   byte
}

const (
	CaptureTapTrackEndPublicationClosed byte = 1
	CaptureTapTrackEndTapStopped        byte = 2
)

// CaptureTapMedia is one already-decrypted ingress RTP packet. ArrivalUnixNano
// is the SFU's receive time, so batching delay does not distort the recording's
// arrival clock. DroppedSinceLast is the number of media frames this stream
// dropped before this one, which lets the recorder represent backpressure as an
// explicit media gap even when drop frames themselves cannot be queued.
type CaptureTapMedia struct {
	TapID            uint32
	StreamID         uint32
	ExtendedSequence uint64
	Timestamp        uint32
	SSRC             uint32
	ArrivalUnixNano  int64
	AudioLevel       byte
	Flags            byte
	DroppedSinceLast uint32
	PayloadType      uint8
	Payload          []byte
}

// CaptureTapMediaPayloadSize is the frame payload length for one RTP payload.
func CaptureTapMediaPayloadSize(rtpPayloadBytes int) int {
	return captureTapMediaFixedPayload + rtpPayloadBytes
}

// EncodeCaptureTapMediaHeader writes the frame header and fixed media fields
// into dst, which must have CaptureTapMediaPayloadSize+4 bytes available. The
// caller copies media.Payload immediately after the returned fixed length.
func EncodeCaptureTapMediaHeader(dst []byte, media *CaptureTapMedia) int {
	need := captureTapFrameHeader + captureTapMediaFixedPayload
	if len(dst) < need || len(media.Payload) > CaptureTapMaxRTPPayload {
		return 0
	}
	payloadLen := CaptureTapMediaPayloadSize(len(media.Payload))
	putCaptureTapFrameHeader(dst, CaptureTapFrameMedia, payloadLen)
	offset := captureTapFrameHeader
	binary.LittleEndian.PutUint32(dst[offset:], media.TapID)
	binary.LittleEndian.PutUint32(dst[offset+4:], media.StreamID)
	binary.LittleEndian.PutUint64(dst[offset+8:], media.ExtendedSequence)
	binary.LittleEndian.PutUint32(dst[offset+16:], media.Timestamp)
	binary.LittleEndian.PutUint32(dst[offset+20:], media.SSRC)
	binary.LittleEndian.PutUint64(dst[offset+24:], uint64(media.ArrivalUnixNano))
	dst[offset+32] = media.AudioLevel
	dst[offset+33] = media.Flags
	binary.LittleEndian.PutUint32(dst[offset+34:], media.DroppedSinceLast)
	dst[offset+38] = media.PayloadType
	return need
}

// DecodeCaptureTapMedia parses one media frame payload. Payload aliases input,
// so the caller copies it before reusing the frame buffer.
func DecodeCaptureTapMedia(input []byte) (CaptureTapMedia, error) {
	if len(input) < captureTapMediaFixedPayload {
		return CaptureTapMedia{}, ErrInvalidCaptureTapFrame
	}
	if len(input)-captureTapMediaFixedPayload > CaptureTapMaxRTPPayload {
		return CaptureTapMedia{}, ErrCaptureTapFrameTooLarge
	}
	media := CaptureTapMedia{
		TapID:            binary.LittleEndian.Uint32(input),
		StreamID:         binary.LittleEndian.Uint32(input[4:]),
		ExtendedSequence: binary.LittleEndian.Uint64(input[8:]),
		Timestamp:        binary.LittleEndian.Uint32(input[16:]),
		SSRC:             binary.LittleEndian.Uint32(input[20:]),
		ArrivalUnixNano:  int64(binary.LittleEndian.Uint64(input[24:])),
		AudioLevel:       input[32],
		Flags:            input[33],
		DroppedSinceLast: binary.LittleEndian.Uint32(input[34:]),
		PayloadType:      input[38],
		Payload:          input[captureTapMediaFixedPayload:],
	}
	return media, nil
}
func putCaptureTapFrameHeader(dst []byte, frameType byte, payloadLen int) {
	dst[0] = frameType
	dst[1] = CaptureTapVersion
	binary.BigEndian.PutUint16(dst[2:], uint16(payloadLen))
}

// EncodeCaptureTapFrame frames payload for control and metadata writes.
func EncodeCaptureTapFrame(frameType byte, payload []byte) ([]byte, error) {
	if len(payload) > CaptureTapMaxFrameBytes-captureTapFrameHeader {
		return nil, ErrCaptureTapFrameTooLarge
	}
	frame := make([]byte, captureTapFrameHeader+len(payload))
	putCaptureTapFrameHeader(frame, frameType, len(payload))
	copy(frame[captureTapFrameHeader:], payload)
	return frame, nil
}

type captureTapBuffer struct {
	data []byte
	off  int
	err  error
}

func (b *captureTapBuffer) read(n int) ([]byte, bool) {
	if b.err != nil || n < 0 || len(b.data)-b.off < n {
		b.err = ErrInvalidCaptureTapFrame
		return nil, false
	}
	out := b.data[b.off : b.off+n]
	b.off += n
	return out, true
}
func (b *captureTapBuffer) u8() (byte, bool) {
	v, ok := b.read(1)
	if !ok {
		return 0, false
	}
	return v[0], true
}
func (b *captureTapBuffer) u16() (uint16, bool) {
	v, ok := b.read(2)
	if !ok {
		return 0, false
	}
	return binary.LittleEndian.Uint16(v), true
}
func (b *captureTapBuffer) u32() (uint32, bool) {
	v, ok := b.read(4)
	if !ok {
		return 0, false
	}
	return binary.LittleEndian.Uint32(v), true
}
