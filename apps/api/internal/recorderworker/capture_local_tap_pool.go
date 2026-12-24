package recorderworker

import (
	"sync"

	"github.com/pion/rtp"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

const (
	// localTapSoundPayload holds any Opus packet a browser sends for speech, so
	// a queued sound packet does not cost a picture packet's memory.
	localTapSoundPayload = 256
	// localTapAudioLevelExtensionID is a receiver-local RFC 8285 one-byte ID.
	// The tap carries the audio level as a field, not as a negotiated header
	// extension, so any valid one-byte ID works as long as the track reports it.
	localTapAudioLevelExtensionID uint8 = 1
)

// localTapBuffer owns everything a pooled packet points at, including the
// audio-level extension, so microphone packets allocate nothing per read.
type localTapBuffer struct {
	payload    []byte
	level      [1]byte
	extensions [1]rtp.Extension
}

type localTapPacketPool struct {
	packets sync.Pool
	sound   sync.Pool
	picture sync.Pool
}

func newLocalTapPacketPool() *localTapPacketPool {
	pool := &localTapPacketPool{}
	pool.packets.New = func() any { return &rtp.Packet{} }
	pool.sound.New = func() any { return &localTapBuffer{payload: make([]byte, localTapSoundPayload)} }
	pool.picture.New = func() any { return &localTapBuffer{payload: make([]byte, protocol.CaptureTapMaxRTPPayload)} }
	return pool
}

// localTapBufferSize is the memory one queued payload takes.
func localTapBufferSize(payload int) int {
	if payload <= localTapSoundPayload {
		return localTapSoundPayload
	}
	return protocol.CaptureTapMaxRTPPayload
}

func (p *localTapPacketPool) buffers(size int) *sync.Pool {
	if size == localTapSoundPayload {
		return &p.sound
	}
	return &p.picture
}

// packet rebuilds the RTP packet the SFU tapped, including the RFC 6464 byte
// when the producer flagged one.
func (p *localTapPacketPool) packet(media protocol.CaptureTapMedia) (*rtp.Packet, *localTapBuffer) {
	packet := p.packets.Get().(*rtp.Packet)
	buffer := p.buffers(localTapBufferSize(len(media.Payload))).Get().(*localTapBuffer)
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
	p.buffers(len(buffer.payload)).Put(buffer)
}
