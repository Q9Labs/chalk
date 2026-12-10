package recorderworker

import "github.com/pion/rtp"

// capturePacketAudioLevel reads the exact RFC 6464 extension byte when the
// capture track implementation exposes its negotiated extension ID.
func capturePacketAudioLevel(track CaptureMediaTrack, packet *rtp.Packet) (uint8, bool) {
	audioTrack, ok := track.(interface{ AudioLevelExtensionID() uint8 })
	if !ok {
		return 0, false
	}
	id := audioTrack.AudioLevelExtensionID()
	if id == 0 {
		return 0, false
	}
	extension := packet.GetExtension(id)
	if len(extension) == 0 {
		return 0, false
	}
	return extension[0], true
}
