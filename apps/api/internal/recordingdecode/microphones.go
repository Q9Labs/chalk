package recordingdecode

import (
	"container/heap"
	"context"
	"fmt"
	"sort"

	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
	"github.com/q9labs/chalk/apps/api/internal/recordingpresentation"
)

// MicrophoneReorderWindow is how many extended sequence numbers a microphone
// packet may trail the newest one already seen. Capture accepts a packet only
// within 1,024 of its newest, and every bundle's fragment is sorted, so four
// times that is a margin, not a guess.
const MicrophoneReorderWindow = 4_096

// MicrophoneSource is one authenticated microphone track of the presentation.
type MicrophoneSource struct {
	Presentation recordingpresentation.MediaSource
	Track        recordingbundle.TrackIdentity
}

// MicrophoneRequest streams microphone RTP without writing media to disk.
// OutputDirectory, FFmpegPath, IncludedSourceKinds, VideoPassthrough and Runner
// are ignored.
type MicrophoneRequest struct {
	Request
	// Load returns one encrypted bundle object exactly as stored.
	Load func(context.Context, BundleFile) ([]byte, error)
	// Open is called once per microphone source, before its first packet, and
	// returns the visitor that receives that source's packets in order.
	Open func(MicrophoneSource) (func(recordingbundle.RTPPacket) error, error)
}

// StreamMicrophones verifies, decrypts and binds every bundle exactly as Write
// does, then hands each microphone source its packets in the order Write's
// spool merge produces: extended-sequence order within a recovery generation,
// generations in capture order, nothing at or after the presentation's end.
// Bundles are loaded one at a time and a source holds at most its reorder
// window, so memory does not grow with the Recording's length.
func StreamMicrophones(ctx context.Context, request MicrophoneRequest) error {
	request.IncludedSourceKinds = []recordingpresentation.MediaKind{recordingpresentation.MediaKindMicrophone}
	if request.Load == nil || request.Open == nil {
		return ErrInvalidRequest
	}
	if err := validateRequest(ctx, request.Request); err != nil {
		return err
	}
	catalog, err := presentationCatalog(request.Presentation)
	if err != nil {
		return err
	}
	streams := make(map[string]*microphoneStream)
	read := func(file BundleFile, total *int64) ([]byte, error) {
		encoded, err := request.Load(ctx, file)
		if err != nil {
			return nil, fmt.Errorf("load encrypted bundle sequence %d: %w", file.Sequence, err)
		}
		if len(encoded) == 0 || int64(len(encoded)) > MaximumInputBytes-*total {
			clear(encoded)
			return nil, fmt.Errorf("%w: encrypted bundle input exceeds bound", ErrInvalidBundle)
		}
		*total += int64(len(encoded))
		return encoded, nil
	}
	_, err = ingestBundles(ctx, request.Request, catalog, read, func(source recordingpresentation.MediaSource, fragment recordingbundle.RTPFragment, generation uint64) error {
		stream := streams[source.SourceID]
		if stream == nil {
			visit, err := request.Open(MicrophoneSource{Presentation: source, Track: fragment.Track})
			if err != nil {
				return err
			}
			stream = &microphoneStream{visit: withinPresentation(opusClockRate, request.DurationMS, visit), generation: generation}
			streams[source.SourceID] = stream
		}
		return stream.add(ctx, fragment, generation)
	})
	sourceIDs := make([]string, 0, len(streams))
	for sourceID := range streams {
		sourceIDs = append(sourceIDs, sourceID)
	}
	sort.Strings(sourceIDs)
	for _, sourceID := range sourceIDs {
		if err == nil {
			err = streams[sourceID].release(0, true)
		}
		streams[sourceID].clear()
	}
	return err
}

// microphoneStream is one source's bounded reorder window.
type microphoneStream struct {
	visit      func(recordingbundle.RTPPacket) error
	pending    spoolPacketHeap
	arrivals   int
	generation uint64
	highest    uint64
	released   recordingbundle.RTPPacket
	emitted    bool
}

func (s *microphoneStream) add(ctx context.Context, fragment recordingbundle.RTPFragment, generation uint64) error {
	if generation < s.generation {
		return fmt.Errorf("%w: source RTP recovery generation regressed", ErrInvalidBundle)
	}
	if generation > s.generation {
		// Recovery generations are concatenated, exactly as the spool keeps them.
		if err := s.release(0, true); err != nil {
			return err
		}
		s.generation, s.highest, s.emitted = generation, 0, false
	}
	if _, err := validateFragmentRun(ctx, fragment); err != nil {
		return err
	}
	for _, packet := range fragment.Packets {
		if s.emitted && packet.ExtendedSequenceNumber <= s.released.ExtendedSequenceNumber {
			if packet.ExtendedSequenceNumber == s.released.ExtendedSequenceNumber && sameStoredRTPPacket(packet, s.released) {
				continue
			}
			return fmt.Errorf("%w: microphone RTP packet arrived after its reorder window", ErrInvalidBundle)
		}
		owned := packet
		owned.Payload = append([]byte(nil), packet.Payload...)
		heap.Push(&s.pending, spoolHeapItem{readerIndex: s.arrivals, packet: owned})
		s.arrivals++
		s.highest = max(s.highest, packet.ExtendedSequenceNumber)
	}
	return s.release(s.highest, false)
}

// release delivers every pending packet that no later packet can precede, or
// all of them when all is set.
func (s *microphoneStream) release(highest uint64, all bool) error {
	for s.pending.Len() > 0 {
		next := s.pending[0].packet
		if !all && next.ExtendedSequenceNumber+MicrophoneReorderWindow > highest {
			return nil
		}
		heap.Pop(&s.pending)
		if s.emitted && next.ExtendedSequenceNumber == s.released.ExtendedSequenceNumber {
			if !sameStoredRTPPacket(next, s.released) {
				return fmt.Errorf("%w: conflicting source RTP packets share an extended sequence", ErrInvalidBundle)
			}
			continue
		}
		// The visitor owns a delivered payload and may retain it.
		if err := s.visit(next); err != nil {
			return err
		}
		s.released, s.emitted = next, true
	}
	return nil
}

func (s *microphoneStream) clear() {
	for index := range s.pending {
		clear(s.pending[index].packet.Payload)
	}
	s.pending = nil
}
