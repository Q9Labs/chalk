package recordingbundle

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"strings"
)

const (
	// CBN2/CBN3: magic, big-endian JSON header length, canonical JSON
	// metadata, then track-ordered records (big-endian length, fixed RTP
	// header bytes, raw payload). v3 appends one RFC 6464 byte per packet.
	binaryBundleMagicV2 = "CBN2"
	binaryBundleMagicV3 = "CBN3"
	maxBinaryHeader     = 1 << 20
	packetHeaderBytesV2 = 20
	packetHeaderBytesV3 = 21
)

type binaryFormat struct {
	version           string
	magic             string
	packetHeaderBytes int
}

func binaryFormatForVersion(version string) (binaryFormat, bool) {
	switch version {
	case Version:
		return binaryFormat{version: Version, magic: binaryBundleMagicV2, packetHeaderBytes: packetHeaderBytesV2}, true
	case VersionV3:
		return binaryFormat{version: VersionV3, magic: binaryBundleMagicV3, packetHeaderBytes: packetHeaderBytesV3}, true
	default:
		return binaryFormat{}, false
	}
}

func binaryFormatForEncoded(encoded []byte) (binaryFormat, bool) {
	if len(encoded) < 4 {
		return binaryFormat{}, false
	}
	switch string(encoded[:4]) {
	case binaryBundleMagicV2:
		return binaryFormatForVersion(Version)
	case binaryBundleMagicV3:
		return binaryFormatForVersion(VersionV3)
	default:
		return binaryFormat{}, false
	}
}

type binaryFragment struct {
	Track       TrackIdentity `json:"track"`
	PacketCount int           `json:"packet_count"`
}

type binaryContent struct {
	Fragments      []binaryFragment      `json:"fragments"`
	TrackTimeline  []TrackTimelineEvent  `json:"track_timeline"`
	LayoutTimeline []LayoutTimelineEvent `json:"layout_timeline"`
	Gaps           []Gap                 `json:"gaps"`
}

type binaryHeader struct {
	Version        string        `json:"version"`
	Manifest       Manifest      `json:"manifest"`
	Content        binaryContent `json:"content"`
	ManifestDigest string        `json:"manifest_digest"`
	ContentDigest  string        `json:"content_digest"`
	BundleDigest   string        `json:"bundle_digest,omitempty"`
}

func encodeBinary(bundle Bundle) ([]byte, error) {
	normalized, err := normalizeBundle(bundle)
	if err != nil {
		return nil, err
	}
	format, ok := binaryFormatForVersion(normalized.Version)
	if !ok {
		return nil, ErrUnknownBundleVersion
	}
	content := binaryContent{
		Fragments:      make([]binaryFragment, 0, len(normalized.Fragments)),
		TrackTimeline:  normalized.TrackTimeline,
		LayoutTimeline: normalized.LayoutTimeline,
		Gaps:           normalized.Gaps,
	}
	size := 0
	for _, fragment := range normalized.Fragments {
		content.Fragments = append(content.Fragments, binaryFragment{Track: fragment.Track, PacketCount: len(fragment.Packets)})
		for _, packet := range fragment.Packets {
			size += 4 + format.packetHeaderBytes + len(packet.Payload)
		}
	}
	contentBytes, err := json.Marshal(content)
	if err != nil {
		return nil, fmt.Errorf("encode binary content metadata: %w", err)
	}
	// The packet records are written once, straight into the bundle behind its header. Every digest is 64 hex
	// characters, so the header's length is known before the records it digests are written.
	placeholder := strings.Repeat("0", 2*sha256.Size)
	normalized.Manifest.ContentSHA256 = placeholder
	wire := binaryHeader{Version: normalized.Version, Manifest: normalized.Manifest, Content: content,
		ManifestDigest: placeholder, ContentDigest: placeholder, BundleDigest: placeholder}
	sized, err := json.Marshal(wire)
	if err != nil {
		return nil, fmt.Errorf("encode binary header: %w", err)
	}
	if len(sized) > maxBinaryHeader || len(sized)+size+8 > maxCanonicalBytes {
		return nil, fmt.Errorf("%w: binary bundle exceeds limit", ErrContentLimit)
	}
	encoded := make([]byte, 8+len(sized), 8+len(sized)+size)
	for _, fragment := range normalized.Fragments {
		for _, packet := range fragment.Packets {
			encoded = appendBinaryPacket(encoded, packet, format)
		}
	}
	packets := encoded[8+len(sized):]
	wire.ContentDigest = binaryDigest(contentBytes, packets)
	wire.Manifest.ContentSHA256 = wire.ContentDigest
	manifestBytes, err := json.Marshal(wire.Manifest)
	if err != nil {
		return nil, fmt.Errorf("encode binary manifest: %w", err)
	}
	wire.ManifestDigest = digestHex(manifestBytes)
	wire.BundleDigest = ""
	unsignedHeader, err := json.Marshal(wire)
	if err != nil {
		return nil, fmt.Errorf("encode binary header: %w", err)
	}
	wire.BundleDigest = binaryDigest(unsignedHeader, packets)
	headerBytes, err := json.Marshal(wire)
	if err != nil {
		return nil, fmt.Errorf("encode binary header: %w", err)
	}
	if len(headerBytes) != len(sized) {
		return nil, fmt.Errorf("%w: binary header is %d bytes, sized for %d", ErrInvalidBundle, len(headerBytes), len(sized))
	}
	copy(encoded, format.magic)
	binary.BigEndian.PutUint32(encoded[4:8], uint32(len(headerBytes)))
	copy(encoded[8:], headerBytes)
	return encoded, nil
}

func appendBinaryPacket(dst []byte, packet RTPPacket, format binaryFormat) []byte {
	dst = binary.BigEndian.AppendUint32(dst, uint32(format.packetHeaderBytes+len(packet.Payload)))
	dst = binary.BigEndian.AppendUint16(dst, packet.SequenceNumber)
	dst = binary.BigEndian.AppendUint64(dst, packet.ExtendedSequenceNumber)
	dst = binary.BigEndian.AppendUint32(dst, packet.Timestamp)
	dst = binary.BigEndian.AppendUint32(dst, packet.SSRC)
	dst = append(dst, packet.PayloadType)
	flags, level := byte(0), byte(0)
	if packet.Marker {
		flags = 1
	}
	if format.packetHeaderBytes == packetHeaderBytesV3 && packet.HasAudioLevel {
		flags |= 2
		level = packet.AudioLevel
	}
	dst = append(dst, flags)
	if format.packetHeaderBytes == packetHeaderBytesV3 {
		dst = append(dst, level)
	}
	return append(dst, packet.Payload...)
}

func binaryDigest(prefix, packets []byte) string {
	hash := sha256.New()
	hash.Write(prefix)
	hash.Write(packets)
	return fmt.Sprintf("%x", hash.Sum(nil))
}
