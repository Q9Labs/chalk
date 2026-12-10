package protocol

import (
	"encoding/binary"
)

func (b *captureTapBuffer) text() (string, bool) {
	n, ok := b.u16()
	if !ok || n == 0 || int(n) > captureTapMaxText {
		b.err = ErrInvalidCaptureTapFrame
		return "", false
	}
	v, ok := b.read(int(n))
	if !ok {
		return "", false
	}
	return string(v), true
}
func (b *captureTapBuffer) finish() error {
	if b.err != nil {
		return b.err
	}
	if b.off != len(b.data) {
		return ErrInvalidCaptureTapFrame
	}
	return nil
}
func appendCaptureTapText(dst []byte, value string) ([]byte, error) {
	if value == "" || len(value) > captureTapMaxText {
		return nil, ErrInvalidCaptureTapFrame
	}
	var size [2]byte
	binary.LittleEndian.PutUint16(size[:], uint16(len(value)))
	dst = append(dst, size[:]...)
	return append(dst, value...), nil
}
func validCaptureTapSource(source byte) bool {
	return source >= CaptureTapSourceMicrophone && source <= CaptureTapSourceScreenAudio
}
func validCaptureTapKind(kind byte) bool {
	return kind == CaptureTapKindAudio || kind == CaptureTapKindVideo
}
func validCaptureTapLayer(layer byte) bool { return layer <= CaptureTapLayerLow }
func validateCaptureTapSelector(track CaptureTapTrackSelector) error {
	if track.Owner == "" || len(track.Owner) > captureTapMaxText || track.Track == "" || len(track.Track) > captureTapMaxText ||
		!validCaptureTapSource(track.Source) || !validCaptureTapKind(track.Kind) || !validCaptureTapLayer(track.Layer) {
		return ErrInvalidCaptureTapFrame
	}
	return nil
}

// EncodeCaptureTapStart encodes the recorder's start-upsert control. Reusing a
// live tap ID adds newly planned tracks; it does not replace the tap.
func EncodeCaptureTapStart(start CaptureTapStart) ([]byte, error) {
	if start.TapID == 0 || start.TenantID == "" || start.EpisodeID == "" || len(start.Tracks) == 0 || len(start.Tracks) > captureTapMaxTracks {
		return nil, ErrInvalidCaptureTapFrame
	}
	payload := make([]byte, 0, 256)
	var fixed [4]byte
	binary.LittleEndian.PutUint32(fixed[:], start.TapID)
	payload = append(payload, fixed[:]...)
	var err error
	if payload, err = appendCaptureTapText(payload, start.TenantID); err != nil {
		return nil, err
	}
	if payload, err = appendCaptureTapText(payload, start.EpisodeID); err != nil {
		return nil, err
	}
	var count [2]byte
	binary.LittleEndian.PutUint16(count[:], uint16(len(start.Tracks)))
	payload = append(payload, count[:]...)
	for _, track := range start.Tracks {
		if err := validateCaptureTapSelector(track); err != nil {
			return nil, err
		}
		if payload, err = appendCaptureTapText(payload, track.Owner); err != nil {
			return nil, err
		}
		if payload, err = appendCaptureTapText(payload, track.Track); err != nil {
			return nil, err
		}
		payload = append(payload, track.Source, track.Kind, track.Layer)
	}
	return EncodeCaptureTapFrame(CaptureTapFrameStart, payload)
}
func DecodeCaptureTapStart(payload []byte) (CaptureTapStart, error) {
	buffer := captureTapBuffer{data: payload}
	tapID, ok := buffer.u32()
	if !ok {
		return CaptureTapStart{}, buffer.err
	}
	tenant, ok := buffer.text()
	if !ok {
		return CaptureTapStart{}, buffer.err
	}
	episode, ok := buffer.text()
	if !ok {
		return CaptureTapStart{}, buffer.err
	}
	count, ok := buffer.u16()
	if !ok || count == 0 || count > captureTapMaxTracks {
		return CaptureTapStart{}, ErrInvalidCaptureTapFrame
	}
	start := CaptureTapStart{TapID: tapID, TenantID: tenant, EpisodeID: episode, Tracks: make([]CaptureTapTrackSelector, 0, count)}
	for range count {
		owner, ok := buffer.text()
		if !ok {
			return CaptureTapStart{}, buffer.err
		}
		trackName, ok := buffer.text()
		if !ok {
			return CaptureTapStart{}, buffer.err
		}
		source, ok := buffer.u8()
		if !ok {
			return CaptureTapStart{}, buffer.err
		}
		kind, ok := buffer.u8()
		if !ok {
			return CaptureTapStart{}, buffer.err
		}
		layer, ok := buffer.u8()
		if !ok {
			return CaptureTapStart{}, buffer.err
		}
		track := CaptureTapTrackSelector{Owner: owner, Track: trackName, Source: source, Kind: kind, Layer: layer}
		if err := validateCaptureTapSelector(track); err != nil {
			return CaptureTapStart{}, err
		}
		start.Tracks = append(start.Tracks, track)
	}
	if err := buffer.finish(); err != nil {
		return CaptureTapStart{}, err
	}
	return start, nil
}
func EncodeCaptureTapStop(stop CaptureTapStop) ([]byte, error) {
	if stop.TapID == 0 {
		return nil, ErrInvalidCaptureTapFrame
	}
	payload := make([]byte, 4)
	binary.LittleEndian.PutUint32(payload, stop.TapID)
	return EncodeCaptureTapFrame(CaptureTapFrameStop, payload)
}
func DecodeCaptureTapStop(payload []byte) (CaptureTapStop, error) {
	if len(payload) != 4 {
		return CaptureTapStop{}, ErrInvalidCaptureTapFrame
	}
	stop := CaptureTapStop{TapID: binary.LittleEndian.Uint32(payload)}
	if stop.TapID == 0 {
		return CaptureTapStop{}, ErrInvalidCaptureTapFrame
	}
	return stop, nil
}
func EncodeCaptureTapKeyframeRequest(request CaptureTapKeyframeRequest) ([]byte, error) {
	if request.TapID == 0 || request.StreamID == 0 {
		return nil, ErrInvalidCaptureTapFrame
	}
	payload := make([]byte, 8)
	binary.LittleEndian.PutUint32(payload, request.TapID)
	binary.LittleEndian.PutUint32(payload[4:], request.StreamID)
	return EncodeCaptureTapFrame(CaptureTapFrameKeyframe, payload)
}
func DecodeCaptureTapKeyframeRequest(payload []byte) (CaptureTapKeyframeRequest, error) {
	if len(payload) != 8 {
		return CaptureTapKeyframeRequest{}, ErrInvalidCaptureTapFrame
	}
	request := CaptureTapKeyframeRequest{TapID: binary.LittleEndian.Uint32(payload), StreamID: binary.LittleEndian.Uint32(payload[4:])}
	if request.TapID == 0 || request.StreamID == 0 {
		return CaptureTapKeyframeRequest{}, ErrInvalidCaptureTapFrame
	}
	return request, nil
}
func EncodeCaptureTapTrackBegin(begin CaptureTapTrackBegin) ([]byte, error) {
	if begin.TapID == 0 || begin.StreamID == 0 || begin.ClockRate == 0 {
		return nil, ErrInvalidCaptureTapFrame
	}
	if err := validateCaptureTapSelector(CaptureTapTrackSelector{Owner: begin.Owner, Track: begin.Track, Source: begin.Source, Kind: begin.Kind, Layer: begin.Layer}); err != nil {
		return nil, err
	}
	payload := make([]byte, 0, 128)
	var fixed [4]byte
	binary.LittleEndian.PutUint32(fixed[:], begin.TapID)
	payload = append(payload, fixed[:]...)
	binary.LittleEndian.PutUint32(fixed[:], begin.StreamID)
	payload = append(payload, fixed[:]...)
	var err error
	if payload, err = appendCaptureTapText(payload, begin.Owner); err != nil {
		return nil, err
	}
	if payload, err = appendCaptureTapText(payload, begin.Track); err != nil {
		return nil, err
	}
	payload = append(payload, begin.Codec, begin.Source, begin.Kind, begin.Layer, begin.PayloadType)
	binary.LittleEndian.PutUint32(fixed[:], begin.ClockRate)
	payload = append(payload, fixed[:]...)
	binary.LittleEndian.PutUint32(fixed[:], begin.SSRC)
	payload = append(payload, fixed[:]...)
	return EncodeCaptureTapFrame(CaptureTapFrameTrackBegin, payload)
}
