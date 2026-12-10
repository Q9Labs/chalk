package recordingpipeline

import (
	"errors"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

func newTestID(t *testing.T) utilities.ID {
	t.Helper()
	id, err := utilities.NewID()
	if err != nil {
		t.Fatalf("new id: %v", err)
	}
	return id
}

func TestCaptureEnvelopeBundleSchemas(t *testing.T) {
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	job := Job{ID: newTestID(t), TenantID: newTestID(t), EpisodeID: newTestID(t), RecordingID: newTestID(t), Kind: JobKindCapture, AttemptCount: 1, FencingGeneration: 1}
	for _, schema := range []string{LegacyRecordingBundleSchema, RecordingBundleSchema, DirectOpusRecordingBundleSchema, "recording_bundle.v4"} {
		t.Run(schema, func(t *testing.T) {
			facts := ClaimFacts{SpaceID: newTestID(t), PolicySnapshotVersion: SupportedPolicySnapshotVersion, HardDeadline: now.Add(time.Hour), CaptureEpoch: 1, BundleSchemaVersion: schema}
			authority, err := NewRecorderJobAuthority(job, facts, newTestID(t), now)
			if schema == "recording_bundle.v4" {
				if !errors.Is(err, ErrInvalidEnvelope) {
					t.Fatalf("unknown schema error = %v, want ErrInvalidEnvelope", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("issue envelope: %v", err)
			}
			decoded, err := DecodeRecorderJobEnvelope(authority.EnvelopeBytes, authority.EnvelopeDigest)
			if err != nil || decoded.BundleSchemaVersion != schema {
				t.Fatalf("decoded schema = %q, %v; want %q", decoded.BundleSchemaVersion, err, schema)
			}
		})
	}
}
