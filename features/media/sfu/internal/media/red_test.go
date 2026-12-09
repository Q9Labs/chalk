package media

import (
	"bytes"
	"testing"

	"github.com/pion/rtp"
)

// redOf builds RED with the publisher's Opus payload type opus: a header per block, then
// the redundant blocks, then the primary.
func redOf(opus byte, redundant [][]byte, primary []byte) []byte {
	var headers, data []byte
	for _, block := range redundant {
		headers = append(headers, 0x80|opus, 960>>6, byte(960&0x3f)<<2|byte(len(block)>>8), byte(len(block)))
		data = append(data, block...)
	}
	return append(append(append(headers, opus), data...), primary...)
}

func TestARedPacketReachesEachSubscriberAsItNegotiated(t *testing.T) {
	previous, current := []byte("previous frame"), []byte("this frame")
	scratch := make([]byte, maxPayloadBytes)
	cases := []struct {
		name    string
		binding *egressBinding
		payload []byte
		want    []byte
		red     bool
	}{
		{"plain Opus gets the primary", &egressBinding{payloadType: 111}, redOf(111, [][]byte{previous}, current), current, false},
		{"plain Opus gets a lone primary", &egressBinding{payloadType: 111}, redOf(111, nil, current), current, false},
		{"RED passes whole", &egressBinding{payloadType: 111, redPayloadType: 63}, redOf(111, [][]byte{previous}, current), redOf(111, [][]byte{previous}, current), true},
		{"RED takes the subscriber's Opus type", &egressBinding{payloadType: 111, redPayloadType: 63}, redOf(109, [][]byte{previous, previous}, current), redOf(111, [][]byte{previous, previous}, current), true},
	}
	for _, c := range cases {
		original := bytes.Clone(c.payload)
		got, red := redPayload(c.binding, c.payload, scratch)
		if !bytes.Equal(got, c.want) || red != c.red {
			t.Errorf("%s: got %q red=%v, want %q red=%v", c.name, got, red, c.want, c.red)
		}
		if !bytes.Equal(c.payload, original) {
			t.Errorf("%s: changed the shared payload", c.name)
		}
	}
}

func TestIngressMarksRedAndDropsRedWhoseBlocksDoNotFit(t *testing.T) {
	packetOf := func(payloadType uint8, payload []byte) []byte {
		raw, err := (&rtp.Packet{Header: rtp.Header{Version: 2, PayloadType: payloadType}, Payload: payload}).Marshal()
		if err != nil {
			t.Fatal(err)
		}
		return raw
	}
	var header rtp.Header
	red := redOf(111, [][]byte{[]byte("previous")}, []byte("current"))
	if packet, ok := parseRTP(&header, packetOf(63, red), false, 63); !ok || !packet.red {
		t.Fatalf("RED: ok=%v red=%v", ok, packet.red)
	}
	if packet, ok := parseRTP(&header, packetOf(111, red), false, 63); !ok || packet.red {
		t.Fatalf("Opus from a RED publisher: ok=%v red=%v", ok, packet.red)
	}
	for _, broken := range [][]byte{red[:3], red[:6], {}} {
		if _, ok := parseRTP(&header, packetOf(63, broken), false, 63); ok {
			t.Fatalf("RED %x whose blocks do not fit was kept", broken)
		}
	}
}
