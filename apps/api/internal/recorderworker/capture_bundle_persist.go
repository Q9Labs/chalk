package recorderworker

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
)

func (w *captureBundleWriter) addTerminalGap(now time.Time) error {
	storageCtx, cancel := context.WithTimeout(context.Background(), w.attempt.config.CloseTimeout)
	defer cancel()
	return w.addTerminalGapWithContext(storageCtx, now)
}

func (w *captureBundleWriter) addTerminalGapWithContext(ctx context.Context, now time.Time) error {
	if w.terminalGap || w.origin.IsZero() {
		return nil
	}
	endMono := w.relative(now)
	if endMono < w.lastMono {
		endMono = w.lastMono
	}
	endMedia := w.relative(now)
	if endMedia < w.lastMedia {
		endMedia = w.lastMedia
	}
	if endMono == 0 && endMedia == 0 && w.lastMono == 0 && w.lastMedia == 0 {
		// A capture that starts and stops within one clock millisecond still needs
		// a positive recording-relative duration for completion and replay.
		endMono, endMedia = 1, 1
	}
	if w.assembler != nil {
		if err := w.closeCurrentBundle(ctx, recordingbundle.CloseReasonExplicit); err != nil {
			return err
		}
	}
	if err := w.appendGapUntil(ctx, endMono, endMedia, true); err != nil {
		return err
	}
	w.terminalGap = true
	return nil
}

// closeWithContext writes what the queue still holds, then the capture's last bundle.
func (w *captureBundleWriter) closeWithContext(ctx context.Context, reason recordingbundle.CloseReason, now time.Time) error {
	if w.queue == nil {
		return w.closeTail(ctx, reason, now)
	}
	drainErr := w.queue.drain(ctx)
	return errors.Join(drainErr, w.closeTail(ctx, reason, now))
}

func (w *captureBundleWriter) closeTail(ctx context.Context, reason recordingbundle.CloseReason, now time.Time) error {
	if err := w.addTerminalGapWithContext(ctx, now); err != nil {
		return err
	}
	if w.assembler != nil {
		if !w.assembler.Closed() {
			endMono, endMedia := w.controlEventClocks(now)
			if w.terminalGap {
				endMono, endMedia = w.lastMono, w.lastMedia
			}
			if err := w.assembler.Close(reason, endMono, endMedia); err != nil && !errors.Is(err, recordingbundle.ErrEmptyBundle) {
				return err
			}
		}
		if w.assembler.Closed() {
			if err := w.persist(ctx); err != nil {
				return err
			}
		}
	}
	if len(w.pendingGaps) > 0 {
		if err := w.ensureAssembler(ctx); err != nil {
			return err
		}
		endMono, endMedia := w.controlEventClocks(now)
		if w.terminalGap {
			endMono, endMedia = w.lastMono, w.lastMedia
		}
		if err := w.assembler.Close(reason, endMono, endMedia); err != nil {
			return err
		}
		if err := w.persist(ctx); err != nil {
			return err
		}
	}
	clear(w.key)
	w.key = nil
	clear(w.contextDigest)
	w.contextDigest = nil
	return nil
}

func (w *captureBundleWriter) persist(ctx context.Context) error {
	if w.assembler == nil {
		return nil
	}
	// Seal borrows the assembler's buffers. A failed attempt leaves them intact
	// because the retry re-reads this bundle; only finishPendingObject clears them.
	sealed, err := w.assembler.Seal()
	if err != nil {
		return err
	}
	if w.key == nil {
		return fmt.Errorf("%w: key unavailable", ErrInvalidCaptureAttempt)
	}
	bundle := sealed.Bundle
	pending := w.assembler.TakePendingGaps()
	w.pendingGaps = append(w.pendingGaps, pending...)
	if w.pendingObject != nil && (w.pendingObject.assembler != w.assembler || w.pendingObject.reservation != w.reservation.ReservationID) {
		return fmt.Errorf("%w: encrypted bundle retry identity mismatch", ErrInvalidCaptureAttempt)
	}
	if w.pendingObject == nil {
		encoded, err := recordingbundle.EncryptSealed(w.key, sealed)
		if err != nil {
			return err
		}
		w.pendingObject = &pendingCaptureObject{
			assembler:   w.assembler,
			reservation: w.reservation.ReservationID,
			body:        encoded,
			checksum:    recordingbundle.ObjectChecksumHex(encoded),
		}
	}
	encoded := w.pendingObject.body
	checksum := w.pendingObject.checksum
	contentType := captureBundleContentType
	if bundle.Version == recordingbundle.LegacyVersion {
		contentType = legacyCaptureBundleContentType
	}
	codec, layer := captureBundleCodecAndLayer(bundle)
	if !w.pendingObject.finalized {
		var upload CaptureBundleUpload
		err := w.attempt.throughOutage(ctx, func() (err error) {
			upload, err = w.attempt.bundles.Finalize(ctx, CaptureBundleFinalize{Authority: w.bundleAuthority(), Reservation: w.reservation, Bundle: bundle, ObjectSize: int64(len(encoded)), ObjectSHA256: checksum, ContentType: contentType, Codec: codec, Layer: layer})
			return err
		})
		if err != nil {
			return fmt.Errorf("finalize recording bundle: %w", err)
		}
		if upload.Reservation.ReservationID != w.reservation.ReservationID || strings.TrimSpace(upload.UploadToken) == "" {
			return fmt.Errorf("%w: finalized bundle authority mismatch", ErrInvalidCaptureAttempt)
		}
		w.pendingObject.upload = upload
		w.pendingObject.finalized = true
	}
	// commit reads the lease when it runs, because upload retries can outlast the lease seen at finalize.
	commit := func() error {
		return w.attempt.throughOutage(ctx, func() error {
			return w.attempt.bundles.Commit(ctx, CaptureBundleCommit{Authority: w.bundleAuthority(), Reservation: w.reservation, UploadToken: w.pendingObject.upload.UploadToken, Bundle: bundle, ObjectSize: int64(len(encoded)), ObjectSHA256: checksum, ContentType: contentType})
		})
	}
	if w.pendingObject.uploadAttempted {
		if err := commit(); err == nil {
			return w.finishPendingObject(&sealed)
		} else if !errors.Is(err, ErrControlPlaneRetryable) && !bundleObjectMissing(err) {
			return fmt.Errorf("resume recording bundle commit: %w", err)
		}
	}
	w.pendingObject.uploadAttempted = true
	if uploadErr := w.uploadPendingObject(ctx, CaptureObjectUpload{Upload: w.pendingObject.upload, Body: encoded, ContentType: contentType, Checksum: checksum}); uploadErr != nil {
		// The object never reached storage, so there is nothing to commit. The sealed bytes stay pending for
		// a later attempt to resume.
		return fmt.Errorf("upload recording bundle: %w", uploadErr)
	}
	if err := commit(); err != nil {
		return fmt.Errorf("commit recording bundle: %w", err)
	}
	return w.finishPendingObject(&sealed)
}

func (w *captureBundleWriter) finishPendingObject(sealed *recordingbundle.SealedBundle) error {
	recordingbundle.ClearSealedBundle(sealed)
	w.clearPendingObject()
	w.assembler = nil
	w.reservation = BundleReservation{}
	return nil
}

func (w *captureBundleWriter) clearPendingObject() {
	if w.pendingObject == nil {
		return
	}
	clear(w.pendingObject.body)
	w.pendingObject = nil
}

func (w *captureBundleWriter) clearTerminalState() {
	w.clearPendingObject()
	clear(w.key)
	w.key = nil
	clear(w.contextDigest)
	w.contextDigest = nil
	w.assembler = nil
	w.reservation = BundleReservation{}
	w.pendingGaps = nil
}

func (w *captureBundleWriter) bundleAuthority() BundleReserveRequest {
	lease := w.attempt.currentLease()
	return BundleReserveRequest{
		TenantID:                w.attempt.authority.TenantID.String(),
		SpaceID:                 w.attempt.authority.SpaceID.String(),
		EpisodeID:               w.attempt.authority.EpisodeID.String(),
		RecordingID:             w.attempt.authority.RecordingID.String(),
		JobID:                   w.attempt.authority.JobID.String(),
		ObjectHandle:            w.attempt.authority.Envelope.ObjectHandle,
		CaptureEpoch:            uint64(w.attempt.authority.CaptureEpoch),
		Attempt:                 w.attempt.authority.AttemptCount,
		FencingGeneration:       w.attempt.authority.FencingGeneration,
		LeaseOwner:              lease.Owner,
		LeaseToken:              lease.Token,
		LeaseExpiresAt:          lease.ExpiresAt,
		EnvelopeDigest:          hex.EncodeToString(w.attempt.authority.EnvelopeDigest),
		EncryptionContextDigest: append([]byte(nil), w.contextDigest...),
	}
}

func captureBundleCodecAndLayer(bundle recordingbundle.Bundle) (string, *string) {
	codecs := make(map[string]struct{})
	layers := make(map[string]struct{})
	for _, fragment := range bundle.Fragments {
		codecs[fragment.Track.Codec] = struct{}{}
		layers[fragment.Track.Layer] = struct{}{}
	}
	codecValues := make([]string, 0, len(codecs))
	for codec := range codecs {
		codecValues = append(codecValues, codec)
	}
	sort.Strings(codecValues)
	codec := "gap"
	if len(codecValues) > 0 {
		codec = strings.Join(codecValues, "+")
	}
	if len(layers) != 1 {
		return codec, nil
	}
	for layer := range layers {
		value := layer
		return codec, &value
	}
	return codec, nil
}
