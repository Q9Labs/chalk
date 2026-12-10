package recordingbundle

import (
	"bytes"
	"fmt"
	"sort"
)

func validateCanonicalPacket(packet *RTPPacket, version string) error {
	if uint16(packet.ExtendedSequenceNumber) != packet.SequenceNumber {
		return fmt.Errorf("%w: extended RTP sequence does not match wire sequence", ErrInvalidBundle)
	}
	if len(packet.Payload) > MaxPacketPayloadBytes {
		return fmt.Errorf("%w: packet payload=%d limit=%d", ErrContentLimit, len(packet.Payload), MaxPacketPayloadBytes)
	}
	if !packet.HasAudioLevel && packet.AudioLevel == 0 {
		return nil
	}
	if version != VersionV3 {
		return fmt.Errorf("%w: audio level requires recording_bundle.v3", ErrInvalidBundle)
	}
	if !packet.HasAudioLevel {
		return fmt.Errorf("%w: audio level without presence flag", ErrInvalidBundle)
	}
	return nil
}

func normalizeBundle(input Bundle) (Bundle, error) {
	bundle := cloneBundle(input)
	if !KnownBundleVersion(bundle.Version) {
		return Bundle{}, fmt.Errorf("%w: bundle version %q", ErrUnknownBundleVersion, bundle.Version)
	}
	if bundle.Manifest.Version != bundle.Version {
		return Bundle{}, fmt.Errorf("%w: bundle and manifest versions differ", ErrInvalidBundle)
	}
	if err := bundle.Manifest.validate(); err != nil {
		return Bundle{}, err
	}
	if err := normalizeCollectionBounds(&bundle); err != nil {
		return Bundle{}, err
	}
	if err := normalizeFragments(&bundle); err != nil {
		return Bundle{}, err
	}
	if err := normalizeTimelines(&bundle); err != nil {
		return Bundle{}, err
	}
	if normalizeEmpty(bundle) {
		return Bundle{}, ErrEmptyBundle
	}
	if normalizeDurationExceeded(bundle.Manifest) {
		return Bundle{}, ErrDurationLimit
	}
	return bundle, nil
}

func normalizeCollectionBounds(bundle *Bundle) error {
	if bundle.Fragments == nil {
		bundle.Fragments = make([]RTPFragment, 0)
	}
	if bundle.TrackTimeline == nil {
		bundle.TrackTimeline = make([]TrackTimelineEvent, 0)
	}
	if bundle.LayoutTimeline == nil {
		bundle.LayoutTimeline = make([]LayoutTimelineEvent, 0)
	}
	if bundle.Gaps == nil {
		bundle.Gaps = make([]Gap, 0)
	}
	if len(bundle.Fragments) > MaxTracks {
		return fmt.Errorf("%w: track count=%d limit=%d", ErrContentLimit, len(bundle.Fragments), MaxTracks)
	}
	if len(bundle.TrackTimeline) > MaxTimelineEvents || len(bundle.LayoutTimeline) > MaxTimelineEvents {
		return fmt.Errorf("%w: timeline count exceeds limit", ErrContentLimit)
	}
	if len(bundle.Gaps) > MaxGaps {
		return fmt.Errorf("%w: gap count exceeds limit", ErrContentLimit)
	}
	return nil
}

func normalizeFragments(bundle *Bundle) error {
	seenTracks := make(map[string]struct{}, len(bundle.Fragments))
	packetCount := 0
	contentBytes := 0
	for index := range bundle.Fragments {
		fragment := &bundle.Fragments[index]
		if err := fragment.Track.validate(); err != nil {
			return err
		}
		trackKey := trackIdentityKey(fragment.Track)
		if _, exists := seenTracks[trackKey]; exists {
			return fmt.Errorf("%w: duplicate track fragment", ErrInvalidBundle)
		}
		seenTracks[trackKey] = struct{}{}
		if len(fragment.Packets) == 0 {
			return fmt.Errorf("%w: empty track fragment", ErrInvalidBundle)
		}
		packetCount += len(fragment.Packets)
		if packetCount > MaxPackets {
			return fmt.Errorf("%w: packet count=%d limit=%d", ErrPacketLimit, packetCount, MaxPackets)
		}
		for packetIndex := range fragment.Packets {
			packet := &fragment.Packets[packetIndex]
			if err := validateCanonicalPacket(packet, bundle.Version); err != nil {
				return err
			}
			contentBytes += len(packet.Payload)
			if contentBytes > int(MaxContentBytes) {
				return fmt.Errorf("%w: payload bytes=%d limit=%d", ErrContentLimit, contentBytes, MaxContentBytes)
			}
			packet.Payload = append([]byte(nil), packet.Payload...)
		}
		sort.SliceStable(fragment.Packets, func(i, j int) bool {
			return packetLess(fragment.Packets[i], fragment.Packets[j])
		})
	}
	sort.Slice(bundle.Fragments, func(i, j int) bool {
		return trackIdentityLess(bundle.Fragments[i].Track, bundle.Fragments[j].Track)
	})
	return nil
}

func normalizeTimelines(bundle *Bundle) error {
	for _, event := range bundle.TrackTimeline {
		if !event.Kind.valid() {
			return fmt.Errorf("%w: unknown track event %q", ErrInvalidBundle, event.Kind)
		}
		if event.MonotonicMilliseconds < 0 || event.MediaMilliseconds < 0 {
			return fmt.Errorf("%w: track event time", ErrNonMonotonicTime)
		}
		if err := event.Track.validate(); err != nil {
			return err
		}
	}
	sort.SliceStable(bundle.TrackTimeline, func(i, j int) bool {
		return trackEventLess(bundle.TrackTimeline[i], bundle.TrackTimeline[j])
	})
	for _, event := range bundle.LayoutTimeline {
		if !event.Kind.valid() || event.Revision == 0 || event.Layout == "" {
			return fmt.Errorf("%w: layout event is invalid", ErrInvalidBundle)
		}
		if event.MonotonicMilliseconds < 0 || event.MediaMilliseconds < 0 {
			return fmt.Errorf("%w: layout event time", ErrNonMonotonicTime)
		}
	}
	sort.SliceStable(bundle.LayoutTimeline, func(i, j int) bool {
		return layoutEventLess(bundle.LayoutTimeline[i], bundle.LayoutTimeline[j])
	})
	for _, gap := range bundle.Gaps {
		if err := gap.validate(); err != nil {
			return err
		}
	}
	sort.SliceStable(bundle.Gaps, func(i, j int) bool { return gapLess(bundle.Gaps[i], bundle.Gaps[j]) })
	return nil
}

func normalizeEmpty(bundle Bundle) bool {
	return len(bundle.Fragments) == 0 && len(bundle.TrackTimeline) == 0 && len(bundle.LayoutTimeline) == 0 && len(bundle.Gaps) == 0
}

func normalizeDurationExceeded(manifest Manifest) bool {
	return manifest.MonotonicRange.EndMilliseconds-manifest.MonotonicRange.StartMilliseconds > MaxBundleDurationMilliseconds ||
		manifest.MediaRange.EndMilliseconds-manifest.MediaRange.StartMilliseconds > MaxBundleDurationMilliseconds
}

func cloneBundle(input Bundle) Bundle {
	output := input
	output.Fragments = make([]RTPFragment, len(input.Fragments))
	for index, fragment := range input.Fragments {
		output.Fragments[index].Track = fragment.Track
		output.Fragments[index].Packets = make([]RTPPacket, len(fragment.Packets))
		for packetIndex, packet := range fragment.Packets {
			output.Fragments[index].Packets[packetIndex] = packet
			output.Fragments[index].Packets[packetIndex].Payload = append([]byte(nil), packet.Payload...)
		}
	}
	output.TrackTimeline = append([]TrackTimelineEvent(nil), input.TrackTimeline...)
	output.LayoutTimeline = append([]LayoutTimelineEvent(nil), input.LayoutTimeline...)
	output.Gaps = append([]Gap(nil), input.Gaps...)
	return output
}

func trackIdentityKey(track TrackIdentity) string {
	return track.TrackID + "\x00" + fmt.Sprintf("%020d", track.Epoch) + "\x00" + track.MID + "\x00" + track.Codec + "\x00" + track.Layer
}

func trackIdentityLess(left, right TrackIdentity) bool {
	if left.TrackID != right.TrackID {
		return left.TrackID < right.TrackID
	}
	if left.Epoch != right.Epoch {
		return left.Epoch < right.Epoch
	}
	if left.MID != right.MID {
		return left.MID < right.MID
	}
	if left.Codec != right.Codec {
		return left.Codec < right.Codec
	}
	return left.Layer < right.Layer
}

func packetLess(left, right RTPPacket) bool {
	if left.ExtendedSequenceNumber != right.ExtendedSequenceNumber {
		return left.ExtendedSequenceNumber < right.ExtendedSequenceNumber
	}
	if left.Timestamp != right.Timestamp {
		return left.Timestamp < right.Timestamp
	}
	if left.SSRC != right.SSRC {
		return left.SSRC < right.SSRC
	}
	if left.PayloadType != right.PayloadType {
		return left.PayloadType < right.PayloadType
	}
	if left.Marker != right.Marker {
		return !left.Marker
	}
	return bytes.Compare(left.Payload, right.Payload) < 0
}

func trackEventLess(left, right TrackTimelineEvent) bool {
	if left.MonotonicMilliseconds != right.MonotonicMilliseconds {
		return left.MonotonicMilliseconds < right.MonotonicMilliseconds
	}
	if left.MediaMilliseconds != right.MediaMilliseconds {
		return left.MediaMilliseconds < right.MediaMilliseconds
	}
	if left.Kind != right.Kind {
		return left.Kind < right.Kind
	}
	if trackIdentityLess(left.Track, right.Track) {
		return true
	}
	if trackIdentityLess(right.Track, left.Track) {
		return false
	}
	return left.Reason < right.Reason
}

func layoutEventLess(left, right LayoutTimelineEvent) bool {
	if left.MonotonicMilliseconds != right.MonotonicMilliseconds {
		return left.MonotonicMilliseconds < right.MonotonicMilliseconds
	}
	if left.MediaMilliseconds != right.MediaMilliseconds {
		return left.MediaMilliseconds < right.MediaMilliseconds
	}
	if left.Kind != right.Kind {
		return left.Kind < right.Kind
	}
	if left.Revision != right.Revision {
		return left.Revision < right.Revision
	}
	return left.Layout < right.Layout
}

func gapLess(left, right Gap) bool {
	if left.StartMonotonicMilliseconds != right.StartMonotonicMilliseconds {
		return left.StartMonotonicMilliseconds < right.StartMonotonicMilliseconds
	}
	if left.EndMonotonicMilliseconds != right.EndMonotonicMilliseconds {
		return left.EndMonotonicMilliseconds < right.EndMonotonicMilliseconds
	}
	if left.StartMediaMilliseconds != right.StartMediaMilliseconds {
		return left.StartMediaMilliseconds < right.StartMediaMilliseconds
	}
	if left.EndMediaMilliseconds != right.EndMediaMilliseconds {
		return left.EndMediaMilliseconds < right.EndMediaMilliseconds
	}
	if left.ReplacementAttempt != right.ReplacementAttempt {
		return left.ReplacementAttempt < right.ReplacementAttempt
	}
	if left.Terminal != right.Terminal {
		return !left.Terminal
	}
	return left.Reason < right.Reason
}
