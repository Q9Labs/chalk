package recordingdecode

import (
	"context"
	"fmt"
	"path/filepath"
	"sort"
	"strings"

	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
	"github.com/q9labs/chalk/apps/api/internal/recordingpresentation"
)

// spoolBundles writes every included source's packets to its RTP spool, merged
// into extended-sequence order within each recovery generation.
func spoolBundles(ctx context.Context, request Request, catalog map[sourceIdentity]recordingpresentation.MediaSource, spoolDirectory string) (map[string]*sourceState, []observedGap, error) {
	states := make(map[string]*sourceState)
	read := func(file BundleFile, total *int64) ([]byte, error) { return readRegularFile(file.Path, total) }
	gaps, err := ingestBundles(ctx, request, catalog, read, func(source recordingpresentation.MediaSource, fragment recordingbundle.RTPFragment, generation uint64) error {
		state := states[source.SourceID]
		if state == nil {
			state = &sourceState{presentation: source, track: fragment.Track, spoolPath: filepath.Join(spoolDirectory, source.SourceID+".rtp")}
			states[source.SourceID] = state
		}
		return appendFragmentRun(ctx, state, fragment, generation)
	})
	if err != nil {
		return nil, nil, err
	}
	stateIDs := make([]string, 0, len(states))
	for sourceID := range states {
		stateIDs = append(stateIDs, sourceID)
	}
	sort.Strings(stateIDs)
	for _, sourceID := range stateIDs {
		if err := finalizeSourceSpool(ctx, states[sourceID]); err != nil {
			return nil, nil, err
		}
	}
	return states, gaps, nil
}

// bundleFragmentVisitor receives each included fragment after its bundle was
// verified, decrypted and bound to the authenticated presentation.
type bundleFragmentVisitor func(source recordingpresentation.MediaSource, fragment recordingbundle.RTPFragment, generation uint64) error

// validateFragmentRun checks one stored fragment's packets: wire and extended
// sequences agree, payloads are bounded, order never regresses and a repeated
// sequence repeats the identical packet. It returns the distinct packet count.
func validateFragmentRun(ctx context.Context, fragment recordingbundle.RTPFragment) (int, error) {
	uniquePacketCount := 0
	for index, packet := range fragment.Packets {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		if uint16(packet.ExtendedSequenceNumber) != packet.SequenceNumber {
			return 0, fmt.Errorf("%w: extended RTP sequence does not match wire sequence", ErrInvalidBundle)
		}
		if len(packet.Payload) > recordingbundle.MaxPacketPayloadBytes {
			return 0, fmt.Errorf("%w: source RTP payload exceeds bound", ErrInvalidBundle)
		}
		if index > 0 && packet.ExtendedSequenceNumber < fragment.Packets[index-1].ExtendedSequenceNumber {
			return 0, fmt.Errorf("%w: source RTP run sequence regressed", ErrInvalidBundle)
		}
		if index > 0 && packet.ExtendedSequenceNumber == fragment.Packets[index-1].ExtendedSequenceNumber {
			if !sameStoredRTPPacket(packet, fragment.Packets[index-1]) {
				return 0, fmt.Errorf("%w: conflicting source RTP packets share an extended sequence", ErrInvalidBundle)
			}
			continue
		}
		uniquePacketCount++
	}
	return uniquePacketCount, nil
}

// absoluteOutputDirectory resolves the directory Write renders into. Streaming
// readers never write files, so only Write requires one.
func absoluteOutputDirectory(directory string) (string, error) {
	if strings.TrimSpace(directory) == "" {
		return "", ErrInvalidRequest
	}
	absolute, err := filepath.Abs(directory)
	if err != nil {
		return "", fmt.Errorf("%w: output directory: %v", ErrInvalidRequest, err)
	}
	return absolute, nil
}
