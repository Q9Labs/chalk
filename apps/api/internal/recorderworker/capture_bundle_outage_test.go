package recorderworker

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
)

// restartingStorage refuses the first call of each kind, as an API that restarts under the capture does.
type restartingStorage struct {
	*captureTestStorage
	refused map[string]bool
}

func (s *restartingStorage) refuse(call string) error {
	if s.refused[call] {
		return nil
	}
	s.refused[call] = true
	return TransportError{Err: errors.New("connection refused")}
}

func (s *restartingStorage) AccessKey(ctx context.Context, input CaptureKeyRequest) (CaptureDataKey, error) {
	if err := s.refuse("key"); err != nil {
		return CaptureDataKey{}, err
	}
	return s.captureTestStorage.AccessKey(ctx, input)
}

func (s *restartingStorage) Reserve(ctx context.Context, input BundleReserveRequest) (BundleReservation, error) {
	if err := s.refuse("reserve"); err != nil {
		return BundleReservation{}, err
	}
	return s.captureTestStorage.Reserve(ctx, input)
}

func (s *restartingStorage) Finalize(ctx context.Context, input CaptureBundleFinalize) (CaptureBundleUpload, error) {
	if err := s.refuse("finalize"); err != nil {
		return CaptureBundleUpload{}, err
	}
	return s.captureTestStorage.Finalize(ctx, input)
}

func (s *restartingStorage) Commit(ctx context.Context, input CaptureBundleCommit) error {
	if err := s.refuse("commit"); err != nil {
		return err
	}
	return s.captureTestStorage.Commit(ctx, input)
}

func TestBundlesAreSavedThroughAnAPIRestart(t *testing.T) {
	t.Parallel()
	origin := time.UnixMilli(1000).UTC()
	writer, saved := newCaptureTestWriter(t, origin)
	storage := &restartingStorage{captureTestStorage: saved, refused: map[string]bool{}}
	writer.attempt.keys, writer.attempt.bundles = storage, storage
	track := &captureTestTrack{capture: captureplane.PulledCaptureTrack{CaptureTrack: captureplane.CaptureTrack{TrackReference: "audio", OwnerReference: "owner", Kind: captureplane.TrackKindAudio, RequestedLayer: captureplane.TrackLayerAuto}, MID: "0"}, codec: "opus"}
	activateCaptureTestTrack(writer, track, origin, 2)
	packet := &rtp.Packet{Header: rtp.Header{SequenceNumber: 1}, Payload: []byte{1}}
	if err := writer.addPacket(context.Background(), holdMedia(captureRuntimeEvent{track: track, packet: packet, at: origin})); err != nil {
		t.Fatalf("an API restart ended the capture before its first packet: %v", err)
	}
	if err := writer.closeCurrentBundle(context.Background(), recordingbundle.CloseReasonExplicit); err != nil {
		t.Fatalf("an API restart ended the capture while it saved a bundle: %v", err)
	}
	if len(storage.refused) != 4 || saved.commits != 1 || saved.uploads != 1 {
		t.Fatalf("refused=%v commits=%d uploads=%d, want all four calls refused once and the bundle saved once", storage.refused, saved.commits, saved.uploads)
	}
}
