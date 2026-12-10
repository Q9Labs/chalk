package recordingbundle

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
)

// errNonCanonical marks bytes that are internally consistent but are not the
// exact form encodeBinary would produce for the same bundle.
var errNonCanonical = errors.Join(ErrInvalidBundle, ErrDigestMismatch)

func decodeBinary(encoded []byte) (Bundle, error) {
	return decodeBinaryMode(encoded, true)
}

// decodeBinaryMode optionally aliases payload slices into encoded. Alias mode
// is only for canonical validation inside this package, where encoded remains
// immutable and retained for at least as long as the decoded bundle.
//
// Canonical form is proven without re-encoding: the digests bind header and
// packet bytes, the header must re-marshal byte for byte, each packet record
// must use only canonical flag bytes, and every collection must already be in
// canonical order.
func decodeBinaryMode(encoded []byte, copyPayload bool) (Bundle, error) {
	format, wire, headerBytes, packetBytes, err := parseBinaryHeader(encoded)
	if err != nil {
		return Bundle{}, err
	}
	if err := verifyBinaryDigests(wire, packetBytes); err != nil {
		return Bundle{}, err
	}
	fragments, err := decodeBinaryFragments(wire.Content.Fragments, packetBytes, format, copyPayload)
	if err != nil {
		return Bundle{}, err
	}
	if err := requireCanonicalBinaryHeader(wire, headerBytes); err != nil {
		return Bundle{}, err
	}
	if err := validateBinaryCanonicalOrder(wire.Content, fragments); err != nil {
		return Bundle{}, err
	}
	normalized, err := normalizeBundle(Bundle{Version: wire.Version, Manifest: wire.Manifest, Fragments: fragments,
		TrackTimeline: wire.Content.TrackTimeline, LayoutTimeline: wire.Content.LayoutTimeline, Gaps: wire.Content.Gaps,
		ManifestDigest: wire.ManifestDigest, ContentDigest: wire.ContentDigest, BundleDigest: wire.BundleDigest})
	if err != nil {
		return Bundle{}, err
	}
	return cloneBundleShallow(normalized), nil
}

func parseBinaryHeader(encoded []byte) (binaryFormat, binaryHeader, []byte, []byte, error) {
	format, ok := binaryFormatForEncoded(encoded)
	if !ok || len(encoded) < 8 || len(encoded) > maxCanonicalBytes {
		return binaryFormat{}, binaryHeader{}, nil, nil, ErrInvalidBundle
	}
	headerLength := int(binary.BigEndian.Uint32(encoded[4:8]))
	if headerLength == 0 || headerLength > maxBinaryHeader || headerLength > len(encoded)-8 {
		return binaryFormat{}, binaryHeader{}, nil, nil, ErrInvalidBundle
	}
	headerBytes := encoded[8 : 8+headerLength]
	if err := rejectDuplicateJSONKeys(headerBytes); err != nil {
		return binaryFormat{}, binaryHeader{}, nil, nil, err
	}
	var wire binaryHeader
	decoder := json.NewDecoder(bytes.NewReader(headerBytes))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&wire); err != nil {
		return binaryFormat{}, binaryHeader{}, nil, nil, fmt.Errorf("%w: binary header: %v", ErrInvalidBundle, err)
	}
	if wire.Version != format.version || wire.Manifest.Version != format.version {
		return binaryFormat{}, binaryHeader{}, nil, nil, ErrUnknownBundleVersion
	}
	if err := checkBinaryHeaderBounds(wire.Content); err != nil {
		return binaryFormat{}, binaryHeader{}, nil, nil, err
	}
	return format, wire, headerBytes, encoded[8+headerLength:], nil
}

func checkBinaryHeaderBounds(content binaryContent) error {
	if len(content.Fragments) > MaxTracks || len(content.TrackTimeline) > MaxTimelineEvents ||
		len(content.LayoutTimeline) > MaxTimelineEvents || len(content.Gaps) > MaxGaps {
		return ErrContentLimit
	}
	packetCount := 0
	for _, fragment := range content.Fragments {
		if fragment.PacketCount < 0 || fragment.PacketCount > MaxPackets-packetCount {
			return ErrPacketLimit
		}
		packetCount += fragment.PacketCount
	}
	return nil
}

func verifyBinaryDigests(wire binaryHeader, packetBytes []byte) error {
	contentBytes, err := json.Marshal(wire.Content)
	if err != nil {
		return ErrInvalidBundle
	}
	if wire.ContentDigest != binaryDigest(contentBytes, packetBytes) || wire.Manifest.ContentSHA256 != wire.ContentDigest {
		return ErrDigestMismatch
	}
	manifestBytes, err := json.Marshal(wire.Manifest)
	if err != nil || wire.ManifestDigest != digestHex(manifestBytes) {
		return ErrDigestMismatch
	}
	unsigned := wire
	unsigned.BundleDigest = ""
	unsignedBytes, err := json.Marshal(unsigned)
	if err != nil {
		return ErrInvalidBundle
	}
	if wire.BundleDigest != binaryDigest(unsignedBytes, packetBytes) {
		return ErrDigestMismatch
	}
	return nil
}

// requireCanonicalBinaryHeader rejects headers that decode to the same values
// but would not be re-emitted byte for byte, including JSON null collections
// that canonical encoding always writes as empty arrays.
func requireCanonicalBinaryHeader(wire binaryHeader, headerBytes []byte) error {
	content := wire.Content
	if content.Fragments == nil || content.TrackTimeline == nil || content.LayoutTimeline == nil || content.Gaps == nil {
		return errNonCanonical
	}
	canonicalHeader, err := json.Marshal(wire)
	if err != nil || !bytes.Equal(canonicalHeader, headerBytes) {
		return errNonCanonical
	}
	return nil
}

func decodeBinaryFragments(fragments []binaryFragment, packetBytes []byte, format binaryFormat, copyPayload bool) ([]RTPFragment, error) {
	decoded := make([]RTPFragment, 0, len(fragments))
	offset, contentSize := 0, 0
	for _, fragment := range fragments {
		packets := make([]RTPPacket, 0, fragment.PacketCount)
		for range fragment.PacketCount {
			packet, next, err := decodeBinaryPacket(packetBytes, offset, format)
			if err != nil {
				return nil, err
			}
			offset = next
			contentSize += len(packet.Payload)
			if contentSize > int(MaxContentBytes) {
				return nil, ErrContentLimit
			}
			if copyPayload {
				packet.Payload = append([]byte(nil), packet.Payload...)
			}
			packets = append(packets, packet)
		}
		decoded = append(decoded, RTPFragment{Track: fragment.Track, Packets: packets})
	}
	if offset != len(packetBytes) {
		return nil, ErrInvalidBundle
	}
	return decoded, nil
}

// decodeBinaryPacket reads one record at offset and returns the next offset.
// The payload aliases packetBytes; callers copy it when they need ownership.
func decodeBinaryPacket(packetBytes []byte, offset int, format binaryFormat) (RTPPacket, int, error) {
	if len(packetBytes)-offset < 4 {
		return RTPPacket{}, 0, ErrInvalidBundle
	}
	recordLength := int(binary.BigEndian.Uint32(packetBytes[offset : offset+4]))
	offset += 4
	if recordLength < format.packetHeaderBytes || recordLength > format.packetHeaderBytes+MaxPacketPayloadBytes ||
		recordLength > len(packetBytes)-offset {
		return RTPPacket{}, 0, ErrInvalidBundle
	}
	header := packetBytes[offset : offset+format.packetHeaderBytes]
	if err := checkBinaryPacketFlags(header, format); err != nil {
		return RTPPacket{}, 0, err
	}
	packet := RTPPacket{
		SequenceNumber: binary.BigEndian.Uint16(header[0:2]), ExtendedSequenceNumber: binary.BigEndian.Uint64(header[2:10]),
		Timestamp: binary.BigEndian.Uint32(header[10:14]), SSRC: binary.BigEndian.Uint32(header[14:18]),
		PayloadType: header[18], Marker: header[19]&1 == 1,
		Payload: packetBytes[offset+format.packetHeaderBytes : offset+recordLength],
	}
	if header[19]&2 != 0 {
		packet.AudioLevel = header[20]
		packet.HasAudioLevel = true
	}
	return packet, offset + recordLength, nil
}

// checkBinaryPacketFlags accepts only flag bytes encodeBinary emits: v2 has a
// marker bit only; v3 adds an audio-level presence bit, and the level byte
// must be zero when that bit is clear.
func checkBinaryPacketFlags(header []byte, format binaryFormat) error {
	if format.packetHeaderBytes == packetHeaderBytesV2 {
		if header[19] > 1 {
			return ErrInvalidBundle
		}
		return nil
	}
	if header[19] > 3 || (header[19]&2 == 0 && header[20] != 0) {
		return ErrInvalidBundle
	}
	return nil
}
