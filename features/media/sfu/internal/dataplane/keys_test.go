package dataplane

import (
	"bytes"
	"net"
	"sync"
	"testing"
	"time"

	"github.com/pion/dtls/v3"
	"github.com/pion/ice/v4"
	"github.com/pion/rtp"
	"github.com/pion/srtp/v3"
	"github.com/pion/webrtc/v4"
)

// The keys derived from upstream Pion's hooks are the ones Pion's own SRTP uses: they open what the
// browser side protected and what the node's Pion protected, for every profile a browser offers.
func TestKeyExportMatchesPionSRTP(t *testing.T) {
	for _, profile := range []Profile{ProfileAEADAES128GCM, ProfileAEADAES256GCM, ProfileAES128CMHMACSHA180} {
		t.Run(srtp.ProtectionProfile(profile).String(), func(t *testing.T) {
			sniffer := newSniffer(t)
			export := &KeyExport{}
			server := newPeer(t, func(settings *webrtc.SettingEngine) {
				export.Configure(settings)
				settings.SetICEUDPMux(ice.NewUDPMuxDefault(ice.UDPMuxParams{UDPConn: sniffer}))
				settings.SetLite(true)
				if err := settings.SetAnsweringDTLSRole(webrtc.DTLSRoleServer); err != nil {
					t.Fatal(err)
				}
			})
			client := newPeer(t, func(settings *webrtc.SettingEngine) {
				settings.SetSRTPProtectionProfiles(dtlsProfile(profile))
			})
			fromClient, fromServer := addTrack(t, client), addTrack(t, server)
			connect(t, client, server)

			payload := []byte("chalk media payload")
			deadline := time.Now().Add(10 * time.Second)
			for !sniffer.has() && time.Now().Before(deadline) {
				for _, track := range []*webrtc.TrackLocalStaticRTP{fromClient, fromServer} {
					_ = track.WriteRTP(&rtp.Packet{Header: rtp.Header{Version: 2, PayloadType: 111, SequenceNumber: 7, Timestamp: 960}, Payload: payload})
				}
				time.Sleep(20 * time.Millisecond)
			}
			inbound, outbound := sniffer.packets()
			if inbound == nil || outbound == nil {
				t.Fatal("no SRTP crossed the node's socket")
			}
			keys, err := export.Keys()
			if err != nil {
				t.Fatal(err)
			}
			if keys.Profile != profile {
				t.Fatalf("profile %#04x, want %#04x", keys.Profile, profile)
			}
			for _, side := range []struct {
				name      string
				key, salt []byte
				packet    []byte
			}{{"remote", keys.RemoteKey, keys.RemoteSalt, inbound}, {"local", keys.LocalKey, keys.LocalSalt, outbound}} {
				context, err := srtp.CreateContext(side.key, side.salt, srtp.ProtectionProfile(profile))
				if err != nil {
					t.Fatal(err)
				}
				var header rtp.Header
				plain, err := context.DecryptRTP(nil, side.packet, &header)
				if err != nil {
					t.Fatalf("%s key: %v", side.name, err)
				}
				if !bytes.HasSuffix(plain, payload) {
					t.Fatalf("%s key opened %x", side.name, plain)
				}
			}
		})
	}
}

func dtlsProfile(profile Profile) dtls.SRTPProtectionProfile {
	return dtls.SRTPProtectionProfile(profile)
}

// sniffer is the node's UDP socket, keeping the first SRTP packet each way.
type sniffer struct {
	*net.UDPConn
	mu                sync.Mutex
	inbound, outbound []byte
}

func newSniffer(t *testing.T) *sniffer {
	t.Helper()
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return &sniffer{UDPConn: conn}
}

func isRTP(b []byte) bool {
	return len(b) > 12 && b[0] >= 128 && b[0] <= 191 && (b[1]&0x7f < 64 || b[1]&0x7f >= 96)
}

func (s *sniffer) ReadFrom(b []byte) (int, net.Addr, error) {
	n, addr, err := s.UDPConn.ReadFrom(b)
	if err == nil && isRTP(b[:n]) {
		s.mu.Lock()
		if s.inbound == nil {
			s.inbound = bytes.Clone(b[:n])
		}
		s.mu.Unlock()
	}
	return n, addr, err
}

func (s *sniffer) WriteTo(b []byte, addr net.Addr) (int, error) {
	if isRTP(b) {
		s.mu.Lock()
		if s.outbound == nil {
			s.outbound = bytes.Clone(b)
		}
		s.mu.Unlock()
	}
	return s.UDPConn.WriteTo(b, addr)
}

func (s *sniffer) has() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.inbound != nil && s.outbound != nil
}

func (s *sniffer) packets() (inbound, outbound []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.inbound, s.outbound
}

func newPeer(t *testing.T, configure func(*webrtc.SettingEngine)) *webrtc.PeerConnection {
	t.Helper()
	engine := &webrtc.MediaEngine{}
	if err := engine.RegisterDefaultCodecs(); err != nil {
		t.Fatal(err)
	}
	settings := webrtc.SettingEngine{}
	settings.SetIncludeLoopbackCandidate(true)
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	configure(&settings)
	pc, err := webrtc.NewAPI(webrtc.WithMediaEngine(engine), webrtc.WithSettingEngine(settings)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	return pc
}

func addTrack(t *testing.T, pc *webrtc.PeerConnection) *webrtc.TrackLocalStaticRTP {
	t.Helper()
	track, err := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}, "audio", "stream")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pc.AddTrack(track); err != nil {
		t.Fatal(err)
	}
	return track
}

// connect negotiates with the client offering and the server answering, as a browser joins the node.
func connect(t *testing.T, client, server *webrtc.PeerConnection) {
	t.Helper()
	offer, err := client.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gathered := webrtc.GatheringCompletePromise(client)
	if err := client.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	<-gathered
	if err := server.SetRemoteDescription(*client.LocalDescription()); err != nil {
		t.Fatal(err)
	}
	answer, err := server.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gathered = webrtc.GatheringCompletePromise(server)
	if err := server.SetLocalDescription(answer); err != nil {
		t.Fatal(err)
	}
	<-gathered
	if err := client.SetRemoteDescription(*server.LocalDescription()); err != nil {
		t.Fatal(err)
	}
}
