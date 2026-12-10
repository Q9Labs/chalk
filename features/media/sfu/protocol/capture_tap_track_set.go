package protocol

import "encoding/binary"

// CaptureTapStart asks the SFU to add tracks to a tap. Reusing a live tap ID
// adds the newly named tracks; it never replaces the tap.
type CaptureTapStart struct {
	TapID     uint32
	TenantID  string
	EpisodeID string
	Tracks    []CaptureTapTrackSelector
}

// CaptureTapRelease removes tracks from a live tap. The SFU stops forwarding
// them and ends each released stream with CaptureTapTrackEndReleased.
type CaptureTapRelease CaptureTapStart

// captureTapSelectorBytes is one encoded selector: two length-prefixed texts
// and the source, kind and layer bytes.
func captureTapSelectorBytes(track CaptureTapTrackSelector) int {
	return 2 + len(track.Owner) + 2 + len(track.Track) + 3
}

// EncodeCaptureTapStart encodes a start-upsert as one or more frames, each
// within CaptureTapMaxFrameBytes. Every frame repeats the tap ID, tenant and
// Episode, so the SFU applies each one as an upsert in order and a large
// Episode never needs a frame larger than the media path's.
func EncodeCaptureTapStart(start CaptureTapStart) ([][]byte, error) {
	return encodeCaptureTapTrackSet(CaptureTapFrameStart, start)
}

// EncodeCaptureTapRelease encodes a release with the same layout and chunking
// as EncodeCaptureTapStart.
func EncodeCaptureTapRelease(release CaptureTapRelease) ([][]byte, error) {
	return encodeCaptureTapTrackSet(CaptureTapFrameRelease, CaptureTapStart(release))
}
func DecodeCaptureTapStart(payload []byte) (CaptureTapStart, error) {
	return decodeCaptureTapTrackSet(payload)
}
func DecodeCaptureTapRelease(payload []byte) (CaptureTapRelease, error) {
	set, err := decodeCaptureTapTrackSet(payload)
	return CaptureTapRelease(set), err
}
func encodeCaptureTapTrackSet(frameType byte, set CaptureTapStart) ([][]byte, error) {
	if set.TapID == 0 || set.TenantID == "" || set.EpisodeID == "" || len(set.Tracks) == 0 || len(set.Tracks) > captureTapMaxTracks {
		return nil, ErrInvalidCaptureTapFrame
	}
	header := make([]byte, 4, 4+4+len(set.TenantID)+len(set.EpisodeID))
	binary.LittleEndian.PutUint32(header, set.TapID)
	var err error
	if header, err = appendCaptureTapText(header, set.TenantID); err != nil {
		return nil, err
	}
	if header, err = appendCaptureTapText(header, set.EpisodeID); err != nil {
		return nil, err
	}
	limit := CaptureTapMaxFrameBytes - captureTapFrameHeader - len(header) - 2
	var frames [][]byte
	for first := 0; first < len(set.Tracks); {
		end, size := first, 0
		for end < len(set.Tracks) {
			if err := validateCaptureTapSelector(set.Tracks[end]); err != nil {
				return nil, err
			}
			next := captureTapSelectorBytes(set.Tracks[end])
			if size+next > limit {
				break
			}
			size += next
			end++
		}
		if end == first {
			return nil, ErrCaptureTapFrameTooLarge
		}
		frame, err := encodeCaptureTapTrackSetFrame(frameType, header, set.Tracks[first:end], size)
		if err != nil {
			return nil, err
		}
		frames = append(frames, frame)
		first = end
	}
	return frames, nil
}
func encodeCaptureTapTrackSetFrame(frameType byte, header []byte, tracks []CaptureTapTrackSelector, size int) ([]byte, error) {
	payload := make([]byte, 0, len(header)+2+size)
	payload = append(payload, header...)
	payload = binary.LittleEndian.AppendUint16(payload, uint16(len(tracks)))
	var err error
	for _, track := range tracks {
		if payload, err = appendCaptureTapText(payload, track.Owner); err != nil {
			return nil, err
		}
		if payload, err = appendCaptureTapText(payload, track.Track); err != nil {
			return nil, err
		}
		payload = append(payload, track.Source, track.Kind, track.Layer)
	}
	return EncodeCaptureTapFrame(frameType, payload)
}
func decodeCaptureTapTrackSet(payload []byte) (CaptureTapStart, error) {
	buffer := captureTapBuffer{data: payload}
	tapID, _ := buffer.u32()
	tenant, _ := buffer.text()
	episode, _ := buffer.text()
	count, ok := buffer.u16()
	if !ok || tapID == 0 || count == 0 || count > captureTapMaxTracks {
		return CaptureTapStart{}, ErrInvalidCaptureTapFrame
	}
	set := CaptureTapStart{TapID: tapID, TenantID: tenant, EpisodeID: episode, Tracks: make([]CaptureTapTrackSelector, 0, count)}
	for range count {
		track, err := decodeCaptureTapSelector(&buffer)
		if err != nil {
			return CaptureTapStart{}, err
		}
		set.Tracks = append(set.Tracks, track)
	}
	if err := buffer.finish(); err != nil {
		return CaptureTapStart{}, err
	}
	return set, nil
}
func decodeCaptureTapSelector(buffer *captureTapBuffer) (CaptureTapTrackSelector, error) {
	owner, _ := buffer.text()
	trackName, _ := buffer.text()
	source, _ := buffer.u8()
	kind, _ := buffer.u8()
	layer, _ := buffer.u8()
	if buffer.err != nil {
		return CaptureTapTrackSelector{}, buffer.err
	}
	track := CaptureTapTrackSelector{Owner: owner, Track: trackName, Source: source, Kind: kind, Layer: layer}
	return track, validateCaptureTapSelector(track)
}
