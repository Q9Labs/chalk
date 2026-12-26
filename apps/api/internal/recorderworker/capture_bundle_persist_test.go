package recorderworker

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
)

var persistTestPayloads = [][]byte{{0x11, 0x12, 0x13}, {0x21, 0x22}, {0x31}}

// newPersistTestWriter returns a writer with a closed, unpersisted bundle that
// holds one Opus track and the payloads in persistTestPayloads.
func newPersistTestWriter(t *testing.T, schema string) (*captureBundleWriter, *captureTestStorage) {
	t.Helper()
	origin := time.UnixMilli(1000).UTC()
	writer, storage := newCaptureTestWriter(t, origin)
	writer.attempt.authority.Envelope.BundleSchemaVersion = schema
	track := &captureTestTrack{capture: captureplane.PulledCaptureTrack{CaptureTrack: captureplane.CaptureTrack{TrackReference: "audio", OwnerReference: "owner", Kind: captureplane.TrackKindAudio, RequestedLayer: captureplane.TrackLayerAuto}, MID: "0"}, codec: "opus"}
	activateCaptureTestTrack(writer, track, origin, 2)
	for index, payload := range persistTestPayloads {
		packet := &rtp.Packet{Header: rtp.Header{SequenceNumber: uint16(index + 1), Timestamp: uint32(index * 960)}, Payload: append([]byte(nil), payload...)}
		if err := writer.addPacket(context.Background(), holdMedia(captureRuntimeEvent{track: track, packet: packet, at: origin.Add(time.Duration(index*20) * time.Millisecond)})); err != nil {
			t.Fatalf("add packet %d: %v", index, err)
		}
	}
	if err := writer.assembler.Close(recordingbundle.CloseReasonExplicit, writer.lastMono, writer.lastMedia); err != nil {
		t.Fatalf("close assembler: %v", err)
	}
	return writer, storage
}

func assertPersistTestPayloads(t *testing.T, key, body []byte, schema string) {
	t.Helper()
	bundle, err := recordingbundle.Decrypt(key, body)
	if err != nil {
		t.Fatalf("decrypt uploaded bundle: %v", err)
	}
	if bundle.Version != schema {
		t.Fatalf("bundle version = %q, want %q", bundle.Version, schema)
	}
	var got [][]byte
	for _, fragment := range bundle.Fragments {
		if fragment.Track.Codec != "opus" {
			t.Fatalf("fragment codec = %q, want opus", fragment.Track.Codec)
		}
		for _, packet := range fragment.Packets {
			got = append(got, packet.Payload)
		}
	}
	if fmt.Sprint(got) != fmt.Sprint(persistTestPayloads) {
		t.Fatalf("uploaded payloads = %v, want %v", got, persistTestPayloads)
	}
}

// Every schema a capture envelope can name must encrypt on the persist path.
// v1 stays on the legacy JSON envelope and content type, as on master.
func TestCaptureBundlePersistEncryptsEveryBundleSchema(t *testing.T) {
	for _, schema := range []string{recordingbundle.LegacyVersion, recordingbundle.Version, recordingbundle.VersionV3} {
		t.Run(schema, func(t *testing.T) {
			writer, storage := newPersistTestWriter(t, schema)
			key := append([]byte(nil), storage.key...)
			if err := writer.persist(context.Background()); err != nil {
				t.Fatalf("persist %s bundle: %v", schema, err)
			}
			if storage.uploads != 1 || storage.commits != 1 {
				t.Fatalf("uploads=%d commits=%d, want 1 and 1", storage.uploads, storage.commits)
			}
			wantContentType := captureBundleContentType
			if schema == recordingbundle.LegacyVersion {
				wantContentType = legacyCaptureBundleContentType
			}
			if storage.upload.ContentType != wantContentType {
				t.Fatalf("content type = %q, want %q", storage.upload.ContentType, wantContentType)
			}
			if storage.manifests[0].Version != schema {
				t.Fatalf("committed manifest version = %q, want %q", storage.manifests[0].Version, schema)
			}
			assertPersistTestPayloads(t, key, storage.upload.Body, schema)
		})
	}
}

// A retryable Finalize failure, or a Finalize answer for the wrong
// reservation, must leave the assembler's sealed bundle intact so the retry
// registers the same codec and layer and uploads the ciphertext it cached.
func TestCaptureBundlePersistRetryKeepsSealedBundleAfterFinalizeFailure(t *testing.T) {
	failures := map[string]func(CaptureBundleFinalize) (CaptureBundleUpload, error){
		"retryable finalize": func(CaptureBundleFinalize) (CaptureBundleUpload, error) {
			return CaptureBundleUpload{}, ErrControlPlaneRetryable
		},
		"authority mismatch": func(input CaptureBundleFinalize) (CaptureBundleUpload, error) {
			reservation := input.Reservation
			reservation.ReservationID = "other-reservation"
			return CaptureBundleUpload{Reservation: reservation, UploadToken: "upload-token"}, nil
		},
	}
	for name, fail := range failures {
		for _, schema := range []string{recordingbundle.Version, recordingbundle.VersionV3} {
			t.Run(name+"/"+schema, func(t *testing.T) {
				writer, storage := newPersistTestWriter(t, schema)
				key := append([]byte(nil), storage.key...)
				// The bundle is borrowed and cleared after commit, so count packets at call time.
				var finalizes []CaptureBundleFinalize
				var finalizePackets []int
				storage.finalize = func(_ context.Context, input CaptureBundleFinalize) (CaptureBundleUpload, error) {
					finalizes = append(finalizes, input)
					finalizePackets = append(finalizePackets, countBundlePackets(input.Bundle))
					if len(finalizes) == 1 {
						return fail(input)
					}
					return CaptureBundleUpload{Reservation: input.Reservation, UploadToken: "upload-token"}, nil
				}
				// The lease is about to run out, so the first persist cannot wait for the API.
				writer.attempt.lease.ExpiresAt = writer.attempt.config.Now()
				if err := writer.closeCurrentBundle(context.Background(), recordingbundle.CloseReasonExplicit); err == nil {
					t.Fatal("first persist succeeded, want a finalize failure")
				} else if name == "retryable finalize" && !errors.Is(err, ErrControlPlaneRetryable) {
					t.Fatalf("first persist error = %v, want retryable", err)
				}
				if writer.pendingObject == nil {
					t.Fatal("failed persist dropped the encrypted object")
				}
				cached := append([]byte(nil), writer.pendingObject.body...)
				if err := writer.closeCurrentBundle(context.Background(), recordingbundle.CloseReasonExplicit); err != nil {
					t.Fatalf("retry persist: %v", err)
				}
				if len(finalizes) != 2 {
					t.Fatalf("finalize calls = %d, want 2", len(finalizes))
				}
				for index, input := range finalizes {
					if input.Codec != "opus" || input.Layer == nil || *input.Layer != captureplane.TrackLayerAuto.String() {
						t.Fatalf("finalize %d codec=%q layer=%v, want opus and %q", index, input.Codec, input.Layer, captureplane.TrackLayerAuto.String())
					}
					if packets := finalizePackets[index]; packets != len(persistTestPayloads) {
						t.Fatalf("finalize %d bundle packets = %d, want %d", index, packets, len(persistTestPayloads))
					}
				}
				if storage.uploads != 1 || !bytes.Equal(storage.upload.Body, cached) {
					t.Fatalf("uploads=%d, uploaded body matches cached ciphertext=%v", storage.uploads, bytes.Equal(storage.upload.Body, cached))
				}
				assertPersistTestPayloads(t, key, storage.upload.Body, schema)
			})
		}
	}
}

func countBundlePackets(bundle recordingbundle.Bundle) int {
	count := 0
	for _, fragment := range bundle.Fragments {
		count += len(fragment.Packets)
	}
	return count
}
