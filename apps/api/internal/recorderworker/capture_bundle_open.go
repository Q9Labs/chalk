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

// ensureAssembler opens the next bundle: the recording key once per attempt, then a reservation for its place.
func (w *captureBundleWriter) ensureAssembler(ctx context.Context) error {
	if w.assembler != nil {
		return nil
	}
	if w.key == nil {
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
	}
	reservationRequestID, err := utilities.NewID()
	if err != nil {
		return fmt.Errorf("generate recording bundle reservation request ID: %w", err)
	}
	request := BundleReserveRequest{
		TenantID: w.attempt.authority.TenantID.String(), SpaceID: w.attempt.authority.SpaceID.String(), EpisodeID: w.attempt.authority.EpisodeID.String(), RecordingID: w.attempt.authority.RecordingID.String(), JobID: w.attempt.authority.JobID.String(),
		ObjectHandle: w.attempt.authority.Envelope.ObjectHandle,
		CaptureEpoch: uint64(w.attempt.authority.CaptureEpoch), Attempt: w.attempt.authority.AttemptCount, FencingGeneration: w.attempt.authority.FencingGeneration,
		EnvelopeDigest:       hex.EncodeToString(w.attempt.authority.EnvelopeDigest),
		ReservationRequestID: reservationRequestID.String(), EncryptionContextDigest: append([]byte(nil), w.contextDigest...),
	}
	var reservation BundleReservation
	err = w.attempt.throughOutage(ctx, func() (err error) {
		lease := w.attempt.currentLease()
		request.LeaseOwner, request.LeaseToken, request.LeaseExpiresAt = lease.Owner, lease.Token, lease.ExpiresAt
		reservation, err = w.attempt.bundles.Reserve(ctx, request)
		return err
	})
	if err != nil {
		return fmt.Errorf("reserve recording bundle: %w", err)
	}
	if reservation.AllocationVersion <= 0 || strings.TrimSpace(reservation.ObjectKey) == "" {
		return fmt.Errorf("%w: invalid bundle reservation", ErrInvalidCaptureAttempt)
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
	if len(w.pendingGaps) > 0 {
		for _, gap := range w.pendingGaps {
			if err := w.assembler.AddGap(gap); err != nil {
				return err
			}
		}
		w.pendingGaps = nil
	}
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
	if w.hasLayout {
		snapshot := w.layout
		snapshot.Kind = recordingbundle.LayoutEventSnapshot
		snapshot.MonotonicMilliseconds = w.lastMono
		snapshot.MediaMilliseconds = w.lastMedia
		if err := w.assembler.AddLayoutEvent(snapshot); err != nil {
			return err
		}
	}
	return nil
}
