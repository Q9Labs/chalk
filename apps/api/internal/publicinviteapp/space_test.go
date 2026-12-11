package publicinviteapp

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/artifactpolicy"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/publicinvites"
	"github.com/q9labs/chalk/apps/api/internal/spaces"
	"github.com/q9labs/chalk/apps/api/internal/tenants"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type recordingSpaces struct{ created []spaces.CreateSpaceInput }

func (s *recordingSpaces) CreateSpace(_ context.Context, input spaces.CreateSpaceInput) (spaces.Space, error) {
	s.created = append(s.created, input)
	return spaces.Space{ID: utilities.IDFromBytes([16]byte{1}), TenantID: input.TenantID, Name: input.Name, Slug: input.Slug,
		AdmissionPolicy: json.RawMessage(`{"mode":"open"}`)}, nil
}

func (s *recordingSpaces) GetSpace(context.Context, utilities.ID, utilities.ID) (spaces.Space, error) {
	return spaces.Space{}, nil
}

type fixedTenant struct{}

func (fixedTenant) GetTenant(_ context.Context, id utilities.ID) (tenants.Tenant, error) {
	return tenants.Tenant{ID: id}, nil
}

// Anonymous quick calls, Play pre-launch robots included, used to inherit the automatic database default, so every
// one of them queued a capture and paged when nobody published media.
func TestAPublicSpaceRecordsOnlyWhenItsStarterAsksAndNeverTranscribes(t *testing.T) {
	created := &recordingSpaces{}
	port, err := NewSpacePort(created, fixedTenant{}, SpaceConfig{ManagedTenantID: utilities.IDFromBytes([16]byte{9}), DefaultMediaPlane: mediaplane.ProviderChalkSFU})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := port.CreatePublicSpace(context.Background(), publicinvites.CreatePublicSpaceInput{
		DisplayName: "Quick call", RequestKey: "request-key-0123456789",
	}); err != nil {
		t.Fatal(err)
	}
	if len(created.created) != 1 {
		t.Fatalf("created %d Spaces, want 1", len(created.created))
	}
	input := created.created[0]
	if !input.RecordingPolicySet || input.RecordingPolicy != artifactpolicy.RecordingManual {
		t.Fatalf("recording policy = %q (set %v), want manual", input.RecordingPolicy, input.RecordingPolicySet)
	}
	if !input.TranscriptionPolicySet || input.TranscriptionPolicy != artifactpolicy.TranscriptionDisabled {
		t.Fatalf("transcription policy = %q (set %v), want disabled", input.TranscriptionPolicy, input.TranscriptionPolicySet)
	}
}
