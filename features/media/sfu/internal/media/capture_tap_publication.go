package media

import (
	"slices"

	"github.com/pion/rtp"
)

func (p *publication) forwardTapStreams(layer *ingressLayer, packet *rtpPacket, header *rtp.Header) {
	streams := p.tapStreams.Load()
	if streams == nil {
		return
	}
	for _, stream := range *streams {
		if stream.matchesLayer(p.video(), layer.rid) {
			stream.forward(layer, packet, header)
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
