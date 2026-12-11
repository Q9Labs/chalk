package media

import (
	"encoding/binary"
	"slices"
	"strings"

	"github.com/pion/webrtc/v4"
)

// RED (RFC 2198) wraps Opus so each packet also carries the previous packet's frame,
// and a subscriber's decoder rebuilds a single lost packet. Browsers send it only
// when the answer prefers it (see preferPublisherAudio).
const (
	mimeTypeRED    = "audio/red"
	redPayloadType = 63
)

var redCapability = webrtc.RTPCodecCapability{MimeType: mimeTypeRED, ClockRate: 48000, Channels: 2, SDPFmtpLine: "111/111"}

// redPayloadTypeOf is the RED payload type among codecs, or 0.
func redPayloadTypeOf(codecs []webrtc.RTPCodecParameters) uint8 {
	for _, codec := range codecs {
		if strings.EqualFold(codec.MimeType, mimeTypeRED) {
			return uint8(codec.PayloadType)
		}
	}
	return 0
}

// voiceOpusFmtp is what a microphone's answer asks of its Opus encoder: in-band FEC, DTX
// while nobody speaks, and a 28 kbps voice.
const voiceOpusFmtp = "minptime=10;useinbandfec=1;usedtx=1;maxaveragebitrate=28000"

// preferPublisherAudio shapes the answer to a publisher's audio section. RED goes first
// when the publisher offered it, because a browser sends the first codec of the answer
// it supports. A microphone's Opus carries voiceOpusFmtp, because a browser configures
// its encoder from the answer's parameters: usedtx=1 lets it send a keep-alive every
// 400 ms instead of 50 packets a second while nobody speaks, and maxaveragebitrate caps
// the voice. Pion would otherwise echo the offer's parameters, which shared tab audio
// keeps, so music is not squeezed into a voice's bitrate.
func preferPublisherAudio(transceiver *webrtc.RTPTransceiver, source string) error {
	if transceiver.Kind() != webrtc.RTPCodecTypeAudio || transceiver.Receiver() == nil {
		return nil
	}
	codecs := transceiver.Receiver().GetParameters().Codecs
	preferred := make([]webrtc.RTPCodecParameters, 0, len(codecs))
	if red := slices.IndexFunc(codecs, func(codec webrtc.RTPCodecParameters) bool { return strings.EqualFold(codec.MimeType, mimeTypeRED) }); red > 0 {
		preferred = append(preferred, codecs[red])
		codecs = slices.Delete(slices.Clone(codecs), red, red+1)
	}
	for _, codec := range codecs {
		if source == sourceMicrophone && strings.EqualFold(codec.MimeType, webrtc.MimeTypeOpus) {
			codec.SDPFmtpLine = voiceOpusFmtp
		}
		preferred = append(preferred, codec)
	}
	return transceiver.SetCodecPreferences(preferred)
}

// redLayout reads a RED payload's block headers: the length of the header section and
// where the primary block, the packet's own frame, starts. ok is false when the
// headers do not fit the payload.
func redLayout(payload []byte) (headers, primary int, ok bool) {
	for headers < len(payload) {
		if payload[headers]&0x80 == 0 {
			headers++
			primary += headers
			return headers, primary, primary <= len(payload)
		}
		if headers+4 > len(payload) {
			return 0, 0, false
		}
		primary += int(binary.BigEndian.Uint16(payload[headers+2:]) & 0x3ff)
		headers += 4
	}
	return 0, 0, false
}

// redPayload is what a subscriber gets of a RED packet. One that negotiated RED gets it
// whole, its blocks named with the subscriber's Opus payload type, copied into scratch
// when that differs from the publisher's. Any other gets the primary Opus block alone.
// parseRTP has dropped every RED payload whose headers do not fit.
func redPayload(binding *egressBinding, payload, scratch []byte) (out []byte, red bool) {
	headers, primary, _ := redLayout(payload)
	switch {
	case binding.redPayloadType == 0:
		return payload[primary:], false
	case payload[0]&0x7f == binding.payloadType:
		return payload, true
	}
	out = scratch[:copy(scratch, payload)]
	for index := 0; index < headers; index += 4 {
		out[index] = out[index]&0x80 | binding.payloadType
	}
	return out, true
}
