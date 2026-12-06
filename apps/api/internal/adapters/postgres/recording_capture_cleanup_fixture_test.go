package postgres_test

import (
	"crypto/sha256"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

func newTerminalCaptureCleanupFixture(t *testing.T) (pgx.Tx, transcriptionAllocationCleanupFixture, string) {
	t.Helper()
	tx, fixture := newAllocationCleanupFixture(t, false, "capture")
	// Reuse the Recording and presentation fixture with a leased Capture job.
	execCleanupFixture(t, tx, `update recording_jobs set attempt_limit = 1 where id = $1`, fixture.jobID.Bytes())
	execCleanupFixture(t, tx, `update recording_pipelines set state = 'capturing_segmented' where recording_id = $1`, fixture.recordingID.Bytes())
	execCleanupFixture(t, tx, `update recording_capacity set reserved_episodes = reserved_episodes + 1,
		reserved_participants = reserved_participants + 1, reserved_input_bitrate_bps = reserved_input_bitrate_bps + 1000 where id = 1`)
	allocationID, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	requestID, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	objectHandle, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	key := "tenants/fixture/recordings/" + fixture.recordingID.String() + "/capture/1/bundles/0"
	digest := sha256.Sum256([]byte(key))
	execCleanupFixture(t, tx, `insert into recording_bundle_allocations (
		id, tenant_id, episode_id, recording_id, job_id, object_handle,
		reservation_request_id, allocation_version, attempt_count, fencing_generation,
		capture_epoch, envelope_digest, sequence_number, codec, monotonic_start_millis,
		monotonic_end_millis, media_start_millis, media_end_millis, object_key,
		upload_token_hash, expected_byte_size, expected_checksum, content_type,
		expires_at, encryption_context_digest, state, object_version, object_etag,
		object_checksum, manifest_digest, committed_at
	) select $1, jobs.tenant_id, jobs.episode_id, jobs.recording_id, jobs.id, $2,
		$3, 1, 1, 1, 1, $4, 0, 'opus', 0, 1000, 0, 1000, $5,
		$4, 1, $4, 'application/vnd.chalk.recording-bundle+json', now() + interval '1 hour',
		$4, 'committed', 'version', 'etag', $4, $4, now()
		from recording_jobs jobs where jobs.id = $6`, allocationID.Bytes(), objectHandle.Bytes(), requestID.Bytes(), digest[:], key, fixture.jobID.Bytes())
	allocatedKey := key + "-allocated"
	allocatedDigest := sha256.Sum256([]byte(allocatedKey))
	execCleanupFixture(t, tx, `insert into recording_bundle_allocations (
		id, tenant_id, episode_id, recording_id, job_id, object_handle,
		reservation_request_id, allocation_version, attempt_count, fencing_generation,
		capture_epoch, envelope_digest, sequence_number, codec, monotonic_start_millis,
		monotonic_end_millis, media_start_millis, media_end_millis, object_key,
		upload_token_hash, expected_byte_size, expected_checksum, content_type,
		expires_at, encryption_context_digest, state
	) select gen_random_uuid(), jobs.tenant_id, jobs.episode_id, jobs.recording_id, jobs.id,
		gen_random_uuid(), gen_random_uuid(), 2, 1, 1, 1, $1, 1, 'opus', 1000, 2000,
		1000, 2000, $2, $3, 1, $3, 'application/vnd.chalk.recording-bundle+json',
		now() + interval '1 hour', $3, 'allocated'
		from recording_jobs jobs where jobs.id = $4`, fixture.digest, allocatedKey, allocatedDigest[:], fixture.jobID.Bytes())
	return tx, fixture, key
}
