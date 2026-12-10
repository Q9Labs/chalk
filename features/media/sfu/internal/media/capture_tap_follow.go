package media

import "github.com/q9labs/chalk/features/media/sfu/protocol"

// captureTapFollow is an auto video stream's choice of simulcast layer. It
// forwards one ingress layer at a time, the one a WebRTC capture subscription
// would get, and moves to another only at that layer's keyframe. The
// translator rewrites sequence numbers, timestamps and VP8 picture identifiers
// across a switch, so the recorder reads one continuous stream with one SSRC.
type captureTapFollow struct {
	translator translator
	ssrc       uint32
	payload    [protocol.CaptureTapMaxRTPPayload]byte
}

// captureTapRequest is the layer policy of a capture pull that names none:
// the best active layer, falling back when it pauses.
var captureTapRequest = layerRequestFor(protocol.Track{})

// captureTapTarget is the layer an auto video stream should forward now, or -1.
func (p *publication) captureTapTarget(now int64) int {
	views := p.views(now)
	return pickRequested(captureTapRequest, views[:])
}

// route reports whether the stream forwards packet of layer, and rewrites media
// into the stream's sequence space when it does. The caller holds the stream's mutex.
func (f *captureTapFollow) route(pub *publication, layer *ingressLayer, packet *rtpPacket, media *protocol.CaptureTapMedia) bool {
	t := &f.translator
	var out outgoing
	if t.layer() == layer.index {
		var ok bool
		if out, ok = t.forward(packet); !ok {
			return false
		}
	} else {
		if layer.index != pub.captureTapTarget(packet.arrival) {
			return false
		}
		if !packet.switchPoint(true) {
			pub.requestKeyframe(layer.index)
			return false
		}
		if f.ssrc == 0 {
			f.ssrc = layer.ssrc
		}
		t.clockRate = uint32(layer.clockRate)
		out = t.begin(layer.index, packet)
	}
	media.ExtendedSequence = packet.extSeq - t.live.seqOffset
	media.Timestamp = out.timestamp
	media.SSRC = f.ssrc
	if packet.hasVP8 && out.vp8.differs(&packet.vp8) {
		payload := f.payload[:copy(f.payload[:], packet.payload)]
		out.vp8.apply(&packet.vp8, payload)
		media.Payload = payload
	}
	return true
}
