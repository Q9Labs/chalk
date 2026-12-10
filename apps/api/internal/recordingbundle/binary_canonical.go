package recordingbundle

import "errors"

// validateBinaryCanonicalOrder checks the ordering part of canonical binary
// form without paying for a full re-encode. Digest validation has already
// proven that the header and packet bytes are internally consistent; these
// checks prove the records were already in the order canonical encoding would
// have chosen.
func validateBinaryCanonicalOrder(content binaryContent, fragments []RTPFragment) error {
	nonCanonical := errors.Join(ErrInvalidBundle, ErrDigestMismatch)
	for index := 1; index < len(fragments); index++ {
		if trackIdentityLess(fragments[index].Track, fragments[index-1].Track) {
			return nonCanonical
		}
	}
	for _, fragment := range fragments {
		for index := 1; index < len(fragment.Packets); index++ {
			if packetLess(fragment.Packets[index], fragment.Packets[index-1]) {
				return nonCanonical
			}
		}
	}
	for index := 1; index < len(content.TrackTimeline); index++ {
		if trackEventLess(content.TrackTimeline[index], content.TrackTimeline[index-1]) {
			return nonCanonical
		}
	}
	for index := 1; index < len(content.LayoutTimeline); index++ {
		if layoutEventLess(content.LayoutTimeline[index], content.LayoutTimeline[index-1]) {
			return nonCanonical
		}
	}
	for index := 1; index < len(content.Gaps); index++ {
		if gapLess(content.Gaps[index], content.Gaps[index-1]) {
			return nonCanonical
		}
	}
	return nil
}
