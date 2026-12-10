package recordingbundle

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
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
	for _, fragment := range normalized.Fragments {
		content.Fragments = append(content.Fragments, binaryFragment{Track: fragment.Track, PacketCount: len(fragment.Packets)})
	}
	packets := encodeBinaryPackets(normalized.Fragments, format)
	contentBytes, err := json.Marshal(content)
	if err != nil {
		return nil, fmt.Errorf("encode binary content metadata: %w", err)
	}
	contentDigest := binaryDigest(contentBytes, packets)
	normalized.Manifest.ContentSHA256 = contentDigest
	manifestBytes, err := json.Marshal(normalized.Manifest)
	if err != nil {
		return nil, fmt.Errorf("encode binary manifest: %w", err)
	}
	wire := binaryHeader{Version: normalized.Version, Manifest: normalized.Manifest, Content: content,
		ManifestDigest: digestHex(manifestBytes), ContentDigest: contentDigest}
	unsignedHeader, err := json.Marshal(wire)
	if err != nil {
		return nil, fmt.Errorf("encode binary header: %w", err)
	}
	wire.BundleDigest = binaryDigest(unsignedHeader, packets)
	headerBytes, err := json.Marshal(wire)
	if err != nil {
		return nil, fmt.Errorf("encode binary header: %w", err)
	}
	if len(headerBytes) > maxBinaryHeader || len(headerBytes)+len(packets)+8 > maxCanonicalBytes {
		return nil, fmt.Errorf("%w: binary bundle exceeds limit", ErrContentLimit)
	}
	encoded := make([]byte, 8, 8+len(headerBytes)+len(packets))
	copy(encoded, format.magic)
	binary.BigEndian.PutUint32(encoded[4:8], uint32(len(headerBytes)))
	encoded = append(encoded, headerBytes...)
	return append(encoded, packets...), nil
}

// encodeBinaryPackets sizes the record area once so large bundles are written
// with a single allocation instead of repeated buffer growth.
func encodeBinaryPackets(fragments []RTPFragment, format binaryFormat) []byte {
	size := 0
	for _, fragment := range fragments {
		for _, packet := range fragment.Packets {
			size += 4 + format.packetHeaderBytes + len(packet.Payload)
		}
	}
	packets := make([]byte, 0, size)
	for _, fragment := range fragments {
		for _, packet := range fragment.Packets {
			packets = appendBinaryPacket(packets, packet, format)
		}
	}
	return packets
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
