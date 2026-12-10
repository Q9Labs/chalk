package media

import (
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"sync"
	"sync/atomic"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

type captureTapServer struct {
	node     *Node
	log      *slog.Logger
	listener *net.UnixListener
	path     string

	nextStream atomic.Uint32

	mu     sync.Mutex
	closed bool
	conns  map[*captureTapConn]struct{}
	wg     sync.WaitGroup
}
type captureTapConn struct {
	server *captureTapServer
	conn   *net.UnixConn
	writer *protocol.CaptureTapWriter

	mu        sync.Mutex
	closed    bool
	regs      map[uint32]*captureTapRegistration
	closeOnce sync.Once
}
type captureTapRegistration struct {
	conn    *captureTapConn
	tapID   uint32
	tenant  string
	episode string

	mu      sync.Mutex
	closed  bool
	streams map[captureTapStreamKey]*captureTapStream
}
type captureTapStreamKey struct {
	owner string
	track string
}
type captureTapStream struct {
	registration *captureTapRegistration
	selector     protocol.CaptureTapTrackSelector
	streamID     uint32
	publication  atomic.Pointer[publication]
	dropped      atomic.Uint32
}

func (n *Node) startCaptureTap(log *slog.Logger, closers ...io.Closer) error {
	if n.cfg.CaptureTapPath == "" {
		return nil
	}
	tap, err := startCaptureTapServer(n, n.cfg.CaptureTapPath, log)
	if err != nil {
		for _, closer := range closers {
			if closer != nil {
				_ = closer.Close()
			}
		}
		return err
	}
	n.captureTap = tap
	return nil
}
func startCaptureTapServer(node *Node, path string, log *slog.Logger) (*captureTapServer, error) {
	if path == "" {
		return nil, errors.New("capture tap path is empty")
	}
	if info, err := os.Stat(path); err == nil {
		if info.Mode()&os.ModeSocket == 0 {
			return nil, fmt.Errorf("capture tap path %q exists and is not a socket", path)
		}
		if err := os.Remove(path); err != nil {
			return nil, fmt.Errorf("remove stale capture tap socket %q: %w", path, err)
		}
	} else if !os.IsNotExist(err) {
		return nil, fmt.Errorf("inspect capture tap socket %q: %w", path, err)
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return nil, fmt.Errorf("listen capture tap socket %q: %w", path, err)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		_ = listener.Close()
		return nil, fmt.Errorf("chmod capture tap socket %q: %w", path, err)
	}
	server := &captureTapServer{node: node, log: log, listener: listener, path: path, conns: map[*captureTapConn]struct{}{}}
	server.wg.Go(server.accept)
	return server, nil
}
func (s *captureTapServer) accept() {
	for {
		conn, err := s.listener.AcceptUnix()
		if err != nil {
			s.mu.Lock()
			closed := s.closed
			s.mu.Unlock()
			if !closed {
				s.log.Warn("capture tap accept failed", "error", err)
			}
			return
		}
		writer, err := protocol.NewCaptureTapWriter(conn, protocol.DefaultCaptureTapWriterConfig())
		if err != nil {
			s.log.Warn("capture tap writer failed", "error", err)
			_ = conn.Close()
			continue
		}
		tapConn := &captureTapConn{server: s, conn: conn, writer: writer, regs: map[uint32]*captureTapRegistration{}}
		s.mu.Lock()
		if s.closed {
			s.mu.Unlock()
			_ = writer.Close()
			continue
		}
		s.conns[tapConn] = struct{}{}
		s.mu.Unlock()
		s.wg.Go(tapConn.read)
	}
}
func (s *captureTapServer) close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	conns := make([]*captureTapConn, 0, len(s.conns))
	for conn := range s.conns {
		conns = append(conns, conn)
	}
	s.mu.Unlock()
	_ = s.listener.Close()
	for _, conn := range conns {
		conn.close()
	}
	s.wg.Wait()
	if err := os.Remove(s.path); err != nil && !os.IsNotExist(err) {
		s.log.Warn("remove capture tap socket", "path", s.path, "error", err)
	}
}
func (s *captureTapServer) removeConn(conn *captureTapConn) {
	s.mu.Lock()
	delete(s.conns, conn)
	s.mu.Unlock()
}

// publications snapshots the episode's publications without holding the node
// lock while session locks are taken.
func (s *captureTapServer) publications(key episodeKey) []*publication {
	s.node.mu.Lock()
	sessions := make([]*Session, 0, len(s.node.sessions))
	for _, session := range s.node.sessions {
		if episodeOf(session.scope) == key {
			sessions = append(sessions, session)
		}
	}
	s.node.mu.Unlock()
	var publications []*publication
	for _, session := range sessions {
		published, _ := session.media()
		publications = append(publications, published...)
	}
	return publications
}

// attachPublication offers one publication to every registration in its
// Episode. attachSession calls it for all of a session's publications, and the
// track hook calls it again when media first arrives.
func (s *captureTapServer) attachPublication(pub *publication) {
	key := episodeOf(pub.session.scope)
	for _, registration := range s.registrations(key) {
		registration.attach(pub)
	}
}
func (s *captureTapServer) attachSession(session *Session) {
	key := episodeOf(session.scope)
	registrations := s.registrations(key)
	if len(registrations) == 0 {
		return
	}
	publications, _ := session.media()
	for _, pub := range publications {
		for _, registration := range registrations {
			registration.attach(pub)
		}
	}
}
func (s *captureTapServer) registrations(key episodeKey) []*captureTapRegistration {
	s.mu.Lock()
	conns := make([]*captureTapConn, 0, len(s.conns))
	for conn := range s.conns {
		conns = append(conns, conn)
	}
	s.mu.Unlock()
	var registrations []*captureTapRegistration
	for _, conn := range conns {
		conn.mu.Lock()
		for _, registration := range conn.regs {
			if registration.tenant == key.tenant && registration.episode == key.episode {
				registrations = append(registrations, registration)
			}
		}
		conn.mu.Unlock()
	}
	return registrations
}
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
		switch frameType {
		case protocol.CaptureTapFrameStart:
			start, err := protocol.DecodeCaptureTapStart(payload)
			if err == nil {
				c.startTap(start)
			}
		case protocol.CaptureTapFrameStop:
			stop, err := protocol.DecodeCaptureTapStop(payload)
			if err == nil {
				c.stopTap(stop.TapID, true)
			}
		case protocol.CaptureTapFrameKeyframe:
			request, err := protocol.DecodeCaptureTapKeyframeRequest(payload)
			if err == nil {
				c.keyframe(request)
			}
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
