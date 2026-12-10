package media

import (
	"errors"
	"io"
	"net"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

func (c *captureTapConn) read() {
	defer c.close()
	reader := protocol.NewCaptureTapFrameReader(c.conn)
	for {
		frameType, payload, err := reader.Read()
		if err != nil {
			if !errors.Is(err, io.EOF) && !errors.Is(err, net.ErrClosed) {
				c.server.log.Warn("capture tap control read failed", "error", err)
			}
			return
		}
		c.control(frameType, payload)
	}
}
func (c *captureTapConn) control(frameType byte, payload []byte) {
	switch frameType {
	case protocol.CaptureTapFrameStart:
		if start, err := protocol.DecodeCaptureTapStart(payload); err == nil {
			c.startTap(start)
		}
	case protocol.CaptureTapFrameRelease:
		if release, err := protocol.DecodeCaptureTapRelease(payload); err == nil {
			c.releaseTracks(release)
		}
	case protocol.CaptureTapFrameStop:
		if stop, err := protocol.DecodeCaptureTapStop(payload); err == nil {
			c.stopTap(stop.TapID, true)
		}
	case protocol.CaptureTapFrameKeyframe:
		if request, err := protocol.DecodeCaptureTapKeyframeRequest(payload); err == nil {
			c.keyframe(request)
		}
	}
}
func (c *captureTapConn) startTap(start protocol.CaptureTapStart) {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	registration := c.regs[start.TapID]
	if registration == nil {
		registration = &captureTapRegistration{conn: c, tapID: start.TapID, tenant: start.TenantID, episode: start.EpisodeID, streams: map[captureTapStreamKey]*captureTapStream{}}
		c.regs[start.TapID] = registration
	}
	c.mu.Unlock()
	if registration.tenant != start.TenantID || registration.episode != start.EpisodeID {
		return
	}
	registration.addTracks(start.Tracks)
	key := episodeKey{tenant: start.TenantID, episode: start.EpisodeID}
	for _, pub := range c.server.publications(key) {
		registration.attach(pub)
	}
}
func (c *captureTapConn) releaseTracks(release protocol.CaptureTapRelease) {
	registration := c.registration(release.TapID)
	if registration != nil && registration.tenant == release.TenantID && registration.episode == release.EpisodeID {
		registration.release(release.Tracks)
	}
}
func (c *captureTapConn) registration(tapID uint32) *captureTapRegistration {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.regs[tapID]
}
func (c *captureTapConn) stopTap(tapID uint32, sendEnd bool) {
	c.mu.Lock()
	registration := c.regs[tapID]
	delete(c.regs, tapID)
	c.mu.Unlock()
	if registration != nil {
		registration.close(sendEnd)
	}
}
func (c *captureTapConn) keyframe(request protocol.CaptureTapKeyframeRequest) {
	registration := c.registration(request.TapID)
	if registration == nil {
		return
	}
	registration.keyframe(request.StreamID)
}
