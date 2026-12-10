package recordingbundle

import "testing"

func TestOpusPacketSamples(t *testing.T) {
	tests := []struct {
		name    string
		payload []byte
		want    uint64
	}{
		{"single twenty millisecond frame", []byte{0x78, 0xff, 0xfe}, 960},
		{"two equal frames", []byte{0x79, 0xff, 0xfe}, 1_920},
		{"compressed frame count", []byte{0x7b, 0x03, 0xff}, 2_880},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got, err := OpusPacketSamples(test.payload)
			if err != nil || got != test.want {
				t.Fatalf("OpusPacketSamples() = %d, %v; want %d", got, err, test.want)
			}
		})
	}
}

func TestOpusPacketSamplesRejectsInvalidPackets(t *testing.T) {
	for _, payload := range [][]byte{{}, {0x03}, {0x03, 0x00}, {0x7f, 0x30}} {
		if _, err := OpusPacketSamples(payload); err == nil {
			t.Fatalf("OpusPacketSamples(%x) succeeded", payload)
		}
	}
}
