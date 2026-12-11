package postgres

import (
	"encoding/json"
	"reflect"

	"github.com/q9labs/chalk/apps/api/internal/spaces"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// spaceChangedFieldTable is the one list of Space fields space.updated can name. The
// contract's changed_fields enum must match it (see the drift test).
var spaceChangedFieldTable = []spaceChangedField{
	{"admission_policy", func(b spaces.Space, i spaces.UpdateSpaceInput) bool {
		return optionalJSONChanged(i.AdmissionPolicy, b.AdmissionPolicy)
	}, false},
	{"default_episode_duration_seconds", func(b spaces.Space, i spaces.UpdateSpaceInput) bool {
		return optionalInt32Changed(i.DefaultEpisodeDurationSeconds, b.DefaultEpisodeDurationSeconds)
	}, false},
	// Held back like recording_policy below: SDK 6.3.2 rejects a changed_fields name it does not list.
	{"expected_size_tier", func(b spaces.Space, i spaces.UpdateSpaceInput) bool {
		return optionalDeepEqualChanged(i.ExpectedSizeTier.Set, i.ExpectedSizeTier.Value, b.ExpectedSizeTier)
	}, true},
	{"linger_window_seconds", func(b spaces.Space, i spaces.UpdateSpaceInput) bool {
		return optionalInt32Changed(i.LingerWindowSeconds, b.LingerWindowSeconds)
	}, false},
	{"maximum_episode_duration_seconds", func(b spaces.Space, i spaces.UpdateSpaceInput) bool {
		return optionalInt32Changed(i.MaximumEpisodeDurationSeconds, b.MaximumEpisodeDurationSeconds)
	}, false},
	{"media_plane", func(b spaces.Space, i spaces.UpdateSpaceInput) bool {
		return optionalStringChanged(i.MediaPlane, b.MediaPlane)
	}, false},
	{"metadata", func(b spaces.Space, i spaces.UpdateSpaceInput) bool {
		return optionalJSONChanged(i.Metadata, b.Metadata)
	}, false},
	{"name", func(b spaces.Space, i spaces.UpdateSpaceInput) bool { return optionalStringChanged(i.Name, b.Name) }, false},
	// TRIPWIRE(owner=api, by=2027-03-04): emit recording_policy and transcription_policy once
	// integrators run an SDK with the open-enum verifier; SDK 6.3.2 rejects names it does not list.
	{"recording_policy", func(b spaces.Space, i spaces.UpdateSpaceInput) bool {
		return optionalComparableChanged(i.RecordingPolicy.Set, i.RecordingPolicy.Value, b.RecordingPolicy)
	}, true},
	{"recurring_policy", func(b spaces.Space, i spaces.UpdateSpaceInput) bool {
		return optionalJSONChanged(i.RecurringPolicy, b.RecurringPolicy)
	}, false},
	{"slug", func(b spaces.Space, i spaces.UpdateSpaceInput) bool { return optionalStringChanged(i.Slug, b.Slug) }, false},
	{"transcript_language", func(b spaces.Space, i spaces.UpdateSpaceInput) bool {
		return optionalDeepEqualChanged(i.TranscriptLanguage.Set, i.TranscriptLanguage.Value, b.TranscriptLanguage)
	}, false},
	{"transcription_policy", func(b spaces.Space, i spaces.UpdateSpaceInput) bool {
		return optionalComparableChanged(i.TranscriptionPolicy.Set, i.TranscriptionPolicy.Value, b.TranscriptionPolicy)
	}, true},
}

type spaceChangedField struct {
	name    string
	changed func(before spaces.Space, input spaces.UpdateSpaceInput) bool
	// held fields are detected but left out of space.updated until installed SDKs accept them.
	held bool
}

// spaceChangedFields returns every changed field and the subset space.updated may carry, both sorted.
func spaceChangedFields(before spaces.Space, input spaces.UpdateSpaceInput) (changed, emitted []string) {
	changed, emitted = []string{}, []string{}
	for _, field := range spaceChangedFieldTable {
		if !field.changed(before, input) {
			continue
		}
		changed = append(changed, field.name)
		if !field.held {
			emitted = append(emitted, field.name)
		}
	}
	return changed, emitted
}

func optionalInt32Changed(input spaces.OptionalInt32, before int32) bool {
	return optionalComparableChanged(input.Set, input.Value, before)
}

func optionalStringChanged(input utilities.OptionalString, before string) bool {
	return optionalComparableChanged(input.Set, input.Value, before)
}

func optionalComparableChanged[T comparable](set bool, value *T, before T) bool {
	return set && value != nil && *value != before
}

func optionalJSONChanged(input utilities.OptionalJSON, before json.RawMessage) bool {
	return input.Set && !semanticJSONEqual(input.Value, before)
}

func optionalDeepEqualChanged[T any](set bool, value T, before T) bool {
	return set && !reflect.DeepEqual(value, before)
}

func semanticJSONEqual(left, right []byte) bool {
	if len(left) == 0 && len(right) == 0 {
		return true
	}
	var leftValue, rightValue any
	if json.Unmarshal(left, &leftValue) != nil || json.Unmarshal(right, &rightValue) != nil {
		return false
	}
	return reflect.DeepEqual(leftValue, rightValue)
}
