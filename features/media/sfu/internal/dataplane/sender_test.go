package dataplane

import (
	"bytes"
	"errors"
	"net/netip"
	"testing"

	"github.com/pion/interceptor"
	"github.com/pion/rtp"
	"github.com/pion/srtp/v3"
)

// lastDatagram keeps a copy of the last datagram written, as the batched writer does.
type lastDatagram struct {
	buf [datagramBytes]byte
	n   int
	to  netip.AddrPort
}

func (l *lastDatagram) WriteToAddrPort(b []byte, addr netip.AddrPort) (int, error) {
	l.n, l.to = copy(l.buf[:], b), addr
	return len(b), nil
}

var testProfiles = map[string]Profile{
	"AES_CM_128_HMAC_SHA1_80": ProfileAES128CMHMACSHA180,
	"AEAD_AES_128_GCM":        ProfileAEADAES128GCM,
	"AEAD_AES_256_GCM":        ProfileAEADAES256GCM,
}

func testContexts(t *testing.T, profile Profile) (send, receive *srtp.Context) {
	t.Helper()
	keyBytes, saltBytes, _ := profile.keyLengths()
	key, salt := bytes.Repeat([]byte{7}, keyBytes), bytes.Repeat([]byte{9}, saltBytes)
	send, err := srtp.CreateContext(key, salt, srtp.ProtectionProfile(profile))
	if err != nil {
		t.Fatal(err)
	}
	receive, err = srtp.CreateContext(key, salt, srtp.ProtectionProfile(profile))
	if err != nil {
		t.Fatal(err)
	}
	return send, receive
}

// forwardedHeader is what the node's packet writer hands Pion: transport sequence and
// audio level extensions, sometimes padding.
func forwardedHeader(extensions []rtp.Extension) *rtp.Header {
	header := &rtp.Header{Version: 2, PayloadType: 96, SequenceNumber: 65530, Timestamp: 90000, SSRC: 0x1234, Extensions: extensions[:0]}
	_ = header.SetExtensionWithProfile(3, []byte{0, 1}, rtp.ExtensionProfileOneByte)
	_ = header.SetExtensionWithProfile(1, []byte{0x7f}, rtp.ExtensionProfileOneByte)
	return header
}

func TestSendEncryptsWhatAReceiverDecrypts(t *testing.T) {
	remote := netip.MustParseAddrPort("192.0.2.1:50000")
	for name, profile := range testProfiles {
		t.Run(name, func(t *testing.T) {
			send, receive := testContexts(t, profile)
			conn := &lastDatagram{}
			sender := NewSender(nil, conn)
			header := forwardedHeader(make([]rtp.Extension, 0, 2))
			payload := bytes.Repeat([]byte{0xab}, 1100)
			// Ten packets cross a sequence wrap; the last is padding only, as a probe is.
			for i := range 10 {
				if i == 9 {
					header.Padding, header.PaddingSize, payload = true, 200, nil
				}
				if _, err := sender.Send(send, remote, header, payload); err != nil {
					t.Fatal(err)
				}
				if conn.to != remote {
					t.Fatalf("sent to %s, want %s", conn.to, remote)
				}
				decrypted, err := receive.DecryptRTP(nil, conn.buf[:conn.n], nil)
				if err != nil {
					t.Fatalf("packet %d: %v", i, err)
				}
				var got rtp.Packet
				if err := got.Unmarshal(decrypted); err != nil {
					t.Fatal(err)
				}
				if got.SequenceNumber != header.SequenceNumber || got.SSRC != header.SSRC || !bytes.Equal(got.Payload, payload) ||
					got.PaddingSize != header.PaddingSize || !bytes.Equal(got.GetExtension(3), []byte{0, 1}) {
					t.Fatalf("packet %d decrypted to %+v", i, got.Header)
				}
				header.SequenceNumber++
			}
		})
	}
}

// The encrypt and send hot path allocates nothing once a stream's SRTP state exists.
func TestSendAllocatesNothing(t *testing.T) {
	remote := netip.MustParseAddrPort("192.0.2.1:50000")
	for name, profile := range testProfiles {
		t.Run(name, func(t *testing.T) {
			send, _ := testContexts(t, profile)
			sender := NewSender(nil, &lastDatagram{})
			header := forwardedHeader(make([]rtp.Extension, 0, 2))
			payload := bytes.Repeat([]byte{0xab}, 1200)
			if _, err := sender.Send(send, remote, header, payload); err != nil {
				t.Fatal(err)
			}
			allocs := testing.AllocsPerRun(1000, func() {
				header.SequenceNumber++
				if _, err := sender.Send(send, remote, header, payload); err != nil {
					t.Fatal(err)
				}
			})
			if allocs != 0 {
				t.Fatalf("Send allocates %.1f times a packet", allocs)
			}
		})
	}
}

func TestSendRefusesAPacketLargerThanADatagram(t *testing.T) {
	send, _ := testContexts(t, ProfileAEADAES128GCM)
	sender := NewSender(nil, &lastDatagram{})
	header := forwardedHeader(make([]rtp.Extension, 0, 2))
	if _, err := sender.Send(send, netip.MustParseAddrPort("192.0.2.1:1"), header, make([]byte, datagramBytes)); !errors.Is(err, errOversized) {
		t.Fatalf("an oversized packet returned %v", err)
	}
}

// Until a UDP pair and Pion's first sent packet, every packet goes through Pion.
func TestSenderLeavesPacketsToPionUntilItCanSend(t *testing.T) {
	sender := NewSender(&KeyExport{}, &lastDatagram{})
	interceptor, _ := sender.Factory().NewInterceptor("")
	var pion int
	writer := interceptor.BindLocalStream(nil, interceptorWriter(func() (int, error) { pion++; return 0, nil }))
	header := forwardedHeader(make([]rtp.Extension, 0, 2))
	_, _ = writer.Write(header, []byte{1}, nil)
	remote := netip.MustParseAddrPort("192.0.2.1:1")
	sender.SetRemote(&remote)
	_, _ = writer.Write(header, []byte{1}, nil)
	if pion != 2 || sender.Active() {
		t.Fatalf("pion sent %d of 2, active %v", pion, sender.Active())
	}
}

type interceptorWriter func() (int, error)

func (w interceptorWriter) Write(*rtp.Header, []byte, interceptor.Attributes) (int, error) {
	return w()
}
