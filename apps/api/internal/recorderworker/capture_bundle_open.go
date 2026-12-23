package recorderworker

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"sort"
	"strings"

	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// ensureAssembler opens the next bundle: the recording key once per attempt, a reservation for the bundle's place, and
// an assembler that starts from the tracks, layout and gaps the last bundle left.
func (w *captureBundleWriter) ensureAssembler(ctx context.Context) error {
	if w.assembler != nil {
		return nil
	}
	if err := w.ensureKey(ctx); err != nil {
		return err
	}
	reservation, err := w.reserveBundle(ctx)
	if err != nil {
		return err
	}
	w.reservation = reservation
	w.reserveOrdinal++
	encryption := recordingbundle.EncryptionContext{Environment: w.attempt.config.Environment, TenantID: w.attempt.authority.TenantID.String(), EpisodeID: w.attempt.authority.EpisodeID.String(), RecordingID: w.attempt.authority.RecordingID.String(), JobID: w.attempt.authority.JobID.String(), BundleSchema: w.attempt.authority.Envelope.BundleSchemaVersion}
	if recordingbundle.BinaryBundleVersion(encryption.BundleSchema) {
		encryption.KeyHandle = w.attempt.authority.Envelope.KeyHandle
	}
	assembler, err := recordingbundle.NewAssembler(recordingbundle.AssemblerConfig{RecordingID: w.attempt.authority.RecordingID.String(), CaptureEpoch: uint64(w.attempt.authority.CaptureEpoch), Sequence: reservation.Sequence, RecorderEnvelopeDigest: hex.EncodeToString(w.attempt.authority.EnvelopeDigest), Encryption: encryption, AllocationVersion: reservation.AllocationVersion})
	if err != nil {
		return err
	}
	w.assembler = assembler
	return w.carryIntoAssembler()
}

func (w *captureBundleWriter) ensureKey(ctx context.Context) error {
	if w.key != nil {
		return nil
	}
	var dataKey CaptureDataKey
	err := w.attempt.throughOutage(ctx, func() (err error) {
		lease := w.attempt.currentLease()
		dataKey, err = w.attempt.keys.AccessKey(ctx, CaptureKeyRequest{
			TenantID: w.attempt.authority.TenantID.String(), SpaceID: w.attempt.authority.SpaceID.String(), EpisodeID: w.attempt.authority.EpisodeID.String(), RecordingID: w.attempt.authority.RecordingID.String(), JobID: w.attempt.authority.JobID.String(),
			KeyHandle: w.attempt.authority.Envelope.KeyHandle, CaptureEpoch: uint64(w.attempt.authority.CaptureEpoch), Attempt: w.attempt.authority.AttemptCount, FencingGeneration: w.attempt.authority.FencingGeneration,
			LeaseOwner: lease.Owner, LeaseToken: lease.Token, LeaseExpiresAt: lease.ExpiresAt, EnvelopeDigest: hex.EncodeToString(w.attempt.authority.EnvelopeDigest),
		})
		return err
	})
	if err != nil {
		return fmt.Errorf("access recording key: %w", err)
	}
	if len(dataKey.Plaintext) != 32 || len(dataKey.EncryptionContextDigest) != sha256.Size {
		clear(dataKey.Plaintext)
		return fmt.Errorf("%w: recording key response is invalid", ErrInvalidCaptureAttempt)
	}
	w.key = dataKey.Plaintext
	w.contextDigest = append([]byte(nil), dataKey.EncryptionContextDigest...)
	return nil
}

func (w *captureBundleWriter) reserveBundle(ctx context.Context) (BundleReservation, error) {
	// One request ID covers every repeat, so the API answers a repeat with the reservation it already made.
	requestID, err := utilities.NewID()
	if err != nil {
		return BundleReservation{}, fmt.Errorf("generate recording bundle reservation request ID: %w", err)
	}
	var reservation BundleReservation
	err = w.attempt.throughOutage(ctx, func() (err error) {
		request := w.bundleAuthority()
		request.ReservationRequestID = requestID.String()
		reservation, err = w.attempt.bundles.Reserve(ctx, request)
		return err
	})
	if err != nil {
		return BundleReservation{}, fmt.Errorf("reserve recording bundle: %w", err)
	}
	if reservation.AllocationVersion <= 0 || strings.TrimSpace(reservation.ObjectKey) == "" {
		return BundleReservation{}, fmt.Errorf("%w: invalid bundle reservation", ErrInvalidCaptureAttempt)
	}
	return reservation, nil
}

func (w *captureBundleWriter) carryIntoAssembler() error {
	for _, gap := range w.pendingGaps {
		if err := w.assembler.AddGap(gap); err != nil {
			return err
		}
	}
	w.pendingGaps = nil
	keys := make([]string, 0, len(w.active))
	for key := range w.active {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		identity := w.active[key]
		if err := w.assembler.AddTrackEvent(recordingbundle.TrackTimelineEvent{Kind: recordingbundle.TrackEventAdded, Track: identity, MonotonicMilliseconds: w.lastMono, MediaMilliseconds: w.lastMedia, Reason: "bundle_start"}); err != nil {
			return err
		}
	}
	if !w.hasLayout {
		return nil
	}
	snapshot := w.layout
	snapshot.Kind = recordingbundle.LayoutEventSnapshot
	snapshot.MonotonicMilliseconds = w.lastMono
	snapshot.MediaMilliseconds = w.lastMedia
	return w.assembler.AddLayoutEvent(snapshot)
}
