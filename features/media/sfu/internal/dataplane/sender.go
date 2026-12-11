package dataplane

import (
	"errors"
	"net/netip"
	"sync"
	"sync/atomic"

	"github.com/pion/interceptor"
	"github.com/pion/rtp"
	"github.com/pion/srtp/v3"
)

// datagramBytes holds the largest RTP packet the node forwards plus its SRTP tag.
const datagramBytes = 1600

// AddrPortWriter is the shard socket the sender writes datagrams to. It copies the
// datagram before it returns, as the node's batched writer and net.UDPConn both do.
type AddrPortWriter interface {
	WriteToAddrPort(b []byte, addr netip.AddrPort) (int, error)
}

// Sender sends one PeerConnection's outgoing RTP itself once Pion's SRTP session is up and
// the selected ICE pair is UDP. It is the innermost interceptor, so Pion's report interceptor
// still sees every packet and its sender reports stay true, but the packet then skips Pion's
// SRTP session, mux endpoint, ICE conn and UDP mux: the sender encrypts it in a preallocated
// buffer with an SRTP context made from the exported keys and writes it to the shard socket.
//
// Pion keeps ICE, DTLS, RTCP and the packets before the switch. The first packet Pion's SRTP
// session sends is the switch: the sender takes every packet after it. Until a UDP pair is
// selected (an ICE-TCP peer never has one) Pion sends everything, and a later switch to a TCP
// pair hands the streams back to Pion's own SRTP context, which has not followed them.
type Sender struct {
	keys    *KeyExport
	conn    AddrPortWriter
	remote  atomic.Pointer[netip.AddrPort]
	context atomic.Pointer[srtp.Context]
	tried   atomic.Bool

	mu     sync.Mutex
	packet rtp.Packet
	header rtp.Header
	buf    [datagramBytes]byte
}

// NewSender sends on conn with keys from export once both are ready.
func NewSender(export *KeyExport, conn AddrPortWriter) *Sender {
	sender := &Sender{keys: export, conn: conn}
	sender.header.Extensions = make([]rtp.Extension, 0, 4)
	return sender
}

// SetRemote is the selected pair's remote address, or nil when the pair is not UDP.
func (s *Sender) SetRemote(remote *netip.AddrPort) { s.remote.Store(remote) }

// Active reports whether the sender has taken over from Pion's SRTP session.
func (s *Sender) Active() bool { return s.context.Load() != nil }

// Factory makes the interceptor that routes the PeerConnection's RTP through the sender.
// Register it before every other interceptor so it wraps Pion's SRTP writer directly.
func (s *Sender) Factory() interceptor.Factory { return senderFactory{s} }

type senderFactory struct{ sender *Sender }

func (f senderFactory) NewInterceptor(string) (interceptor.Interceptor, error) {
	return &senderInterceptor{sender: f.sender}, nil
}

type senderInterceptor struct {
	interceptor.NoOp
	sender *Sender
}

func (i *senderInterceptor) BindLocalStream(_ *interceptor.StreamInfo, next interceptor.RTPWriter) interceptor.RTPWriter {
	return interceptor.RTPWriterFunc(func(header *rtp.Header, payload []byte, attributes interceptor.Attributes) (int, error) {
		return i.sender.write(next, header, payload, attributes)
	})
}

func (s *Sender) write(next interceptor.RTPWriter, header *rtp.Header, payload []byte, attributes interceptor.Attributes) (int, error) {
	remote := s.remote.Load()
	if context := s.context.Load(); context != nil && remote != nil {
		return s.Send(context, *remote, header, payload)
	}
	n, err := next.Write(header, payload, attributes)
	if err == nil && n > 0 && remote != nil && !s.tried.Load() {
		s.activate(header)
	}
	return n, err
}

// activate makes the sender's SRTP context once Pion's session has sent its first packet,
// so the DTLS handshake is over and the keys are final. That packet's stream continues on
// the new context, which must carry its rollover counter when it was the last before a wrap.
func (s *Sender) activate(first *rtp.Header) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.tried.Swap(true) {
		return
	}
	keys, err := s.keys.Keys()
	if err != nil {
		return
	}
	context, err := srtp.CreateContext(keys.LocalKey, keys.LocalSalt, srtp.ProtectionProfile(keys.Profile))
	if err != nil {
		return
	}
	if first.SequenceNumber == 0xffff {
		context.SetROC(first.SSRC, 1)
	}
	s.context.Store(context)
	activations.Add(1)
}

// activations counts the senders that took over from Pion in this process.
var activations atomic.Uint64

// Activations is how many senders have taken over from Pion's SRTP session in this process,
// so a test can tell the fast path carried its media.
func Activations() uint64 { return activations.Load() }

var errOversized = errors.New("dataplane: RTP packet larger than a datagram")

// Send encrypts one packet in place in the sender's buffer and writes it to remote.
// It allocates nothing.
func (s *Sender) Send(context *srtp.Context, remote netip.AddrPort, header *rtp.Header, payload []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.packet.Header, s.packet.Payload = *header, payload
	n, err := s.packet.MarshalTo(s.buf[:datagramBytes-srtpTrailerBytes])
	s.packet.Payload = nil
	if err != nil {
		return 0, errOversized
	}
	encrypted, err := context.EncryptRTP(s.buf[:0], s.buf[:n], &s.header)
	if err != nil {
		return 0, err
	}
	return s.conn.WriteToAddrPort(encrypted, remote)
}

// srtpTrailerBytes is room for the largest SRTP auth tag (GCM's 16 bytes) and a ROC.
const srtpTrailerBytes = 20
