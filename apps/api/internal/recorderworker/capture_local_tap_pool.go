package recorderworker

import (
	"sync"

	"github.com/pion/rtp"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// localTapPayloads are the sizes of buffer a packet can get, and the last is the largest payload. A packet keeps its
// whole buffer while the captureHold has it, and speech is under 200 bytes, so one size would hold a tenth of the sound.
var localTapPayloads = [...]int{256, 1280, protocol.CaptureTapMaxRTPPayload}

const (
	// localTapAudioLevelExtensionID is a receiver-local RFC 8285 one-byte ID.
	// The tap carries the audio level as a field, not as a negotiated header
	// extension, so any valid one-byte ID works as long as the track reports it.
	localTapAudioLevelExtensionID uint8 = 1
)

// localTapBuffer owns everything a pooled packet points at, including the
// audio-level extension, so microphone packets allocate nothing per read.
type localTapBuffer struct {
	payload    []byte
	size       int // its index in localTapPayloads
	level      [1]byte
	extensions [1]rtp.Extension
}

type localTapPacketPool struct {
	packets sync.Pool
	buffers [len(localTapPayloads)]sync.Pool
}

func newLocalTapPacketPool() *localTapPacketPool {
	pool := &localTapPacketPool{}
	pool.packets.New = func() any { return &rtp.Packet{} }
	for size, bytes := range localTapPayloads {
		pool.buffers[size].New = func() any { return &localTapBuffer{payload: make([]byte, bytes), size: size} }
	}
	return pool
}

// localTapSize is the index of the smallest buffer that holds payload.
func localTapSize(payload int) int {
	size := 0
	for payload > localTapPayloads[size] {
		size++
	}
	return size
}

// localTapBufferSize is the memory one queued payload takes.
func localTapBufferSize(payload int) int { return localTapPayloads[localTapSize(payload)] }

// packet rebuilds the RTP packet the SFU tapped, including the RFC 6464 byte
// when the producer flagged one.
func (p *localTapPacketPool) packet(media protocol.CaptureTapMedia) (*rtp.Packet, *localTapBuffer) {
	packet := p.packets.Get().(*rtp.Packet)
	buffer := p.buffers[localTapSize(len(media.Payload))].Get().(*localTapBuffer)
	copied := buffer.payload[:len(media.Payload)]
	copy(copied, media.Payload)
	*packet = rtp.Packet{Payload: copied}
	packet.Header = rtp.Header{
		Version: 2, Marker: media.Flags&protocol.CaptureTapMediaMarker != 0,
		PayloadType: media.PayloadType, SequenceNumber: uint16(media.ExtendedSequence), Timestamp: media.Timestamp, SSRC: media.SSRC,
	}
	if media.Flags&protocol.CaptureTapMediaHasAudioLevel != 0 {
		buffer.level[0] = media.AudioLevel
		packet.Extensions = buffer.extensions[:0]
		_ = packet.SetExtensionWithProfile(localTapAudioLevelExtensionID, buffer.level[:], rtp.ExtensionProfileOneByte)
	}
	return packet, buffer
}

func (p *localTapPacketPool) release(packet *rtp.Packet, buffer *localTapBuffer) {
	if packet == nil || buffer == nil {
		return
	}
	*packet = rtp.Packet{}
	p.packets.Put(packet)
	p.buffers[buffer.size].Put(buffer)
}
