package recordingbundle

import "fmt"

func (a *Assembler) closeLocked(reason CloseReason, monotonicMilliseconds, mediaMilliseconds int64) error {
	if a.closed {
		return a.closeErr
	}
	if err := a.checkClosableLocked(reason); err != nil {
		return err
	}
	if err := a.extendCloseTimeLocked(monotonicMilliseconds, mediaMilliseconds); err != nil {
		return err
	}
	encoded, err := Encode(a.closingBundleLocked(reason))
	if err != nil {
		return err
	}
	decoded, err := a.decodeSealedLocked(encoded)
	if err != nil {
		return err
	}
	// The sealed bundle holds its own bytes, so the packets accepted into this one are dropped and their slabs reused.
	a.fragments = nil
	a.payloadArena.release()
	a.closed = true
	a.closeReason = reason
	a.sealed = &SealedBundle{Bundle: decoded, Bytes: encoded, ContentBytes: a.contentBytes, PacketCount: a.packetCount}
	return nil
}

func (a *Assembler) checkClosableLocked(reason CloseReason) error {
	if !reason.valid() {
		return fmt.Errorf("%w: close reason %q", ErrInvalidBundle, reason)
	}
	if len(a.fragments) == 0 && len(a.trackEvents) == 0 && len(a.layoutEvents) == 0 && len(a.gaps) == 0 {
		return ErrEmptyBundle
	}
	return nil
}

// extendCloseTimeLocked moves the bundle end to the close time without ever
// shrinking the range already covered by accepted media and events.
func (a *Assembler) extendCloseTimeLocked(monotonicMilliseconds, mediaMilliseconds int64) error {
	if !a.hasTime {
		a.touchTimeLocked(monotonicMilliseconds, mediaMilliseconds)
	}
	monotonicMilliseconds = max(monotonicMilliseconds, a.endMono)
	mediaMilliseconds = max(mediaMilliseconds, a.endMedia)
	if monotonicMilliseconds-a.startMono > a.cfg.MaxDurationMilliseconds || mediaMilliseconds-a.startMedia > a.cfg.MaxDurationMilliseconds {
		return ErrDurationLimit
	}
	a.endMono, a.endMedia = monotonicMilliseconds, mediaMilliseconds
	return nil
}

func (a *Assembler) closingBundleLocked(reason CloseReason) Bundle {
	bundle := Bundle{
		Version: a.cfg.Encryption.BundleSchema,
		Manifest: Manifest{
			Version:                a.cfg.Encryption.BundleSchema,
			RecordingID:            a.cfg.RecordingID,
			CaptureEpoch:           a.cfg.CaptureEpoch,
			Sequence:               a.cfg.Sequence,
			RecorderEnvelopeDigest: a.cfg.RecorderEnvelopeDigest,
			MonotonicRange:         TimeRange{StartMilliseconds: a.startMono, EndMilliseconds: a.endMono},
			MediaRange:             TimeRange{StartMilliseconds: a.startMedia, EndMilliseconds: a.endMedia},
			CloseReason:            reason,
			AllocationVersion:      a.cfg.AllocationVersion,
			Encryption:             a.cfg.Encryption,
		},
		Fragments:      make([]RTPFragment, 0, len(a.fragments)),
		TrackTimeline:  append([]TrackTimelineEvent(nil), a.trackEvents...),
		LayoutTimeline: append([]LayoutTimelineEvent(nil), a.layoutEvents...),
		Gaps:           append([]Gap(nil), a.gaps...),
	}
	for _, fragment := range a.fragments {
		bundle.Fragments = append(bundle.Fragments, RTPFragment{Track: fragment.Track, Packets: append([]RTPPacket(nil), fragment.Packets...)})
	}
	return bundle
}

// decodeSealedLocked validates the freshly encoded bytes. Binary bundles alias
// payloads into encoded, which the sealed bundle retains and never mutates.
func (a *Assembler) decodeSealedLocked(encoded []byte) (Bundle, error) {
	if BinaryBundleVersion(a.cfg.Encryption.BundleSchema) {
		return decodeBinaryMode(encoded, false)
	}
	return Decode(encoded)
}
