package recorderworker

import (
	"bytes"
	"time"

	"github.com/pion/rtcp"
	"github.com/pion/rtp"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

// heldMedia is one packet or sender report as the worker keeps it until it is written. A second of speech is fifty packets
// of about a hundred bytes, so what a packet costs beside its payload decides how much sound a worker can hold: it keeps
// neither the transport's buffer nor a whole rtp.Packet.
type heldMedia struct {
	track   CaptureMediaTrack
	at      time.Time
	report  *rtcp.SenderReport
	payload []byte

	timestamp   uint32
	ssrc        uint32
	dropped     uint32 // packets of the track that the hold dropped just before this one
	sequence    uint16
	payloadType uint8
	marker      bool
	level       uint8
	hasLevel    bool
}

// heldMediaOverhead is what a heldMedia costs beside its payload: its own 96 bytes, and the quarter more that a growing
// list keeps free.
const heldMediaOverhead = 120

// holdMedia copies what the recording needs from event, which leaves the packet to its transport.
func holdMedia(event captureRuntimeEvent) heldMedia {
	media := heldMedia{track: event.track, at: event.at, report: event.report}
	if packet := event.packet; packet != nil {
		media.payload = bytes.Clone(packet.Payload)
		media.timestamp, media.ssrc, media.sequence = packet.Timestamp, packet.SSRC, packet.SequenceNumber
		media.payloadType, media.marker = packet.PayloadType, packet.Marker
		media.level, media.hasLevel = capturePacketAudioLevel(event.track, packet)
	}
	return media
}

func (m heldMedia) bytes() int64 { return int64(cap(m.payload)) + heldMediaOverhead }

func (m heldMedia) video() bool { return capturedVideo(m.track, m.report) }

// capturedVideo says whether media is a packet of a camera or a shared screen, and neither sound nor a report.
func capturedVideo(track CaptureMediaTrack, report *rtcp.SenderReport) bool {
	return report == nil && track.CaptureTrack().Kind == captureplane.TrackKindVideo
}

func (m heldMedia) packet() *rtp.Packet {
	return &rtp.Packet{Payload: m.payload, Header: rtp.Header{
		Version: 2, Marker: m.marker, PayloadType: m.payloadType, SequenceNumber: m.sequence, Timestamp: m.timestamp, SSRC: m.ssrc,
	}}
}
