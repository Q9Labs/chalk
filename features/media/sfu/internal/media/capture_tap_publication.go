package media

import (
	"slices"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

func (p *publication) forwardTapStreams(layer *ingressLayer, packet *rtpPacket, header *rtp.Header) {
	streams := p.tapStreams.Load()
	if streams == nil {
		return
	}
	for _, stream := range *streams {
		if stream.matchesLayer(p.video(), layer.rid) {
			stream.forward(p, layer, packet, header)
		}
	}
}

func (p *publication) addTapStream(added *captureTapStream) {
	p.mu.Lock()
	defer p.mu.Unlock()
	next := []*captureTapStream{added}
	if current := p.tapStreams.Load(); current != nil {
		next = append(slices.Clone(*current), added)
	}
	p.tapStreams.Store(&next)
}

func (p *publication) removeTapStream(removed *captureTapStream) {
	p.mu.Lock()
	defer p.mu.Unlock()
	current := p.tapStreams.Load()
	if current == nil {
		return
	}
	next := slices.DeleteFunc(slices.Clone(*current), func(existing *captureTapStream) bool { return existing == removed })
	p.tapStreams.Store(&next)
}

// captureTapKeyframeForLayer asks for the first frame a newly bound tap can
// decode. Publication registration often happens before the first RID exists, so
// the attach-time request cannot wait for the control path to ask later.
func (p *publication) captureTapKeyframeForLayer(layer *ingressLayer) {
	if layer == nil || !p.video() {
		return
	}
	streams := p.tapStreams.Load()
	if streams == nil {
		return
	}
	for _, stream := range *streams {
		if stream.matchesLayer(true, layer.rid) {
			p.requestKeyframe(layer.index)
			return
		}
	}
}

func (p *publication) closeTapStreams() {
	streams := p.tapStreams.Load()
	if streams == nil {
		return
	}
	for _, stream := range *streams {
		stream.closePublication(p)
	}
}

// captureTapLayerMatches reports whether a packet of the layer may reach a
// stream that asked for request. Every layer of an auto video stream may: its
// captureTapFollow forwards one of them at a time.
func captureTapLayerMatches(request byte, video bool, rid string) bool {
	if !video || request == protocol.CaptureTapLayerAuto {
		return true
	}
	// A video stream without RID is the publication's only and therefore highest layer.
	if rid == "" {
		return request == protocol.CaptureTapLayerHigh
	}
	switch request {
	case protocol.CaptureTapLayerHigh:
		return rid == "h"
	case protocol.CaptureTapLayerMedium:
		return rid == "m"
	case protocol.CaptureTapLayerLow:
		return rid == "l"
	default:
		return false
	}
}
func captureTapCodec(pub *publication) byte {
	if pub.video() {
		return protocol.CaptureTapCodecVP8
	}
	return protocol.CaptureTapCodecOpus
}
func captureTapSource(source string) byte {
	switch source {
	case "microphone":
		return protocol.CaptureTapSourceMicrophone
	case "camera":
		return protocol.CaptureTapSourceCamera
	case "screen":
		return protocol.CaptureTapSourceScreen
	case "screen_audio":
		return protocol.CaptureTapSourceScreenAudio
	default:
		return protocol.CaptureTapSourceUnknown
	}
}
func captureTapKind(kind webrtc.RTPCodecType) byte {
	if kind == webrtc.RTPCodecTypeVideo {
		return protocol.CaptureTapKindVideo
	}
	return protocol.CaptureTapKindAudio
}
