package postgres

import (
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
)

// Only a capture worker that says it writes audio levels gets a v3 envelope,
// so a worker from before v3 keeps writing bundles it can produce during a
// rolling deploy, and an epoch handoff keeps the Recording's binary format.
func TestCaptureBundleSchemaFollowsWorkerAudioLevelSupport(t *testing.T) {
	legacy := &recordingpipeline.RecorderJobEnvelope{BundleSchemaVersion: recordingpipeline.LegacyRecordingBundleSchema}
	binary := &recordingpipeline.RecorderJobEnvelope{BundleSchemaVersion: recordingpipeline.RecordingBundleSchema}
	direct := &recordingpipeline.RecorderJobEnvelope{BundleSchemaVersion: recordingpipeline.DirectOpusRecordingBundleSchema}
	for _, test := range []struct {
		name          string
		binaryEnabled bool
		audioLevels   bool
		previous      *recordingpipeline.RecorderJobEnvelope
		want          string
	}{
		{"new worker", true, true, nil, recordingpipeline.DirectOpusRecordingBundleSchema},
		{"worker without audio levels", true, false, nil, recordingpipeline.RecordingBundleSchema},
		{"binary bundles off", false, true, nil, recordingpipeline.LegacyRecordingBundleSchema},
		{"handoff from binary to new worker", false, true, binary, recordingpipeline.DirectOpusRecordingBundleSchema},
		{"handoff from v3 to worker without audio levels", true, false, direct, recordingpipeline.RecordingBundleSchema},
		{"handoff keeps legacy", true, true, legacy, recordingpipeline.LegacyRecordingBundleSchema},
	} {
		if got := captureBundleSchemaVersion(test.binaryEnabled, test.audioLevels, test.previous); got != test.want {
			t.Errorf("%s: schema = %s, want %s", test.name, got, test.want)
		}
	}
}
