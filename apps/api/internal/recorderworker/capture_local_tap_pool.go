package recorderworker

import (
	"sync"

	"github.com/pion/rtp"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

const (
	localTapMaxPayload = 2048
	// localTapAudioLevelExtensionID is a receiver-local RFC 8285 one-byte ID.
	// The tap carries the audio level as a field, not as a negotiated header
	// extension, so any valid one-byte ID works as long as the track reports it.
	localTapAudioLevelExtensionID uint8 = 1
)

// localTapBuffer owns everything a pooled packet points at, including the
// audio-level extension, so microphone packets allocate nothing per read.
type localTapBuffer struct {
	payload    [localTapMaxPayload]byte
	level      [1]byte
	extensions [1]rtp.Extension
}

type localTapPacketPool struct {
	packets sync.Pool
	buffers sync.Pool
}

func newLocalTapPacketPool() *localTapPacketPool {
	pool := &localTapPacketPool{}
	pool.packets.New = func() any { return &rtp.Packet{} }
	pool.buffers.New = func() any { return &localTapBuffer{} }
	return pool
}

// packet rebuilds the RTP packet the SFU tapped, including the RFC 6464 byte
// when the producer flagged one.
func (p *localTapPacketPool) packet(media protocol.CaptureTapMedia) (*rtp.Packet, *localTapBuffer) {
	packet := p.packets.Get().(*rtp.Packet)
	buffer := p.buffers.Get().(*localTapBuffer)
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
	p.buffers.Put(buffer)
}
