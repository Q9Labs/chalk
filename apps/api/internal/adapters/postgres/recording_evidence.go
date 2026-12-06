package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// ErrRecordingNotFound means the Tenant holds no Recording with that id.
var ErrRecordingNotFound = errors.New("recording not found")

// RecordingEvidence is what Postgres holds about one Recording's pipeline, as diagnose reads it: one item per
// recording job, each with the job's declaration and the rows its checks judge (observability/registry/areas/
// recording.json and transcription.json declare them). Error codes are workers' and providers' words, so the
// query keeps a code only when it is a short lowercase token and says "unrecognized" otherwise.
type RecordingEvidence struct {
	Tenant struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"tenant"`
	Items []RecordingEvidenceItem `json:"items"`
}

// RecordingEvidenceItem is one job: its declaration and its rows, in the registry's row shape.
type RecordingEvidenceItem struct {
	Declaration map[string]any   `json:"declaration"`
	Rows        []map[string]any `json:"rows"`
}

// ReadRecordingEvidence reads one Recording's jobs and what each left behind. It only reads.
func ReadRecordingEvidence(ctx context.Context, db interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, tenantID, recordingID utilities.ID) (RecordingEvidence, error) {
	var document []byte
	if err := db.QueryRow(ctx, recordingEvidenceSQL, tenantID.Bytes(), recordingID.Bytes()).Scan(&document); err != nil {
		return RecordingEvidence{}, fmt.Errorf("read recording evidence: %w", err)
	}
	if document == nil {
		return RecordingEvidence{}, ErrRecordingNotFound
	}
	var evidence RecordingEvidence
	if err := json.Unmarshal(document, &evidence); err != nil {
		return RecordingEvidence{}, fmt.Errorf("decode recording evidence: %w", err)
	}
	return evidence, nil
}

const recordingEvidenceSQL = `
with recording as (
    select r.id, r.tenant_id, t.name as tenant_name
    from recordings r join tenants t on t.id = r.tenant_id
    where r.tenant_id = $1 and r.id = $2
), jobs as (
    select j.*, p.stop_requested_at, res.state as reservation_state,
        exists (select 1 from recording_job_attempt_authorities a where a.job_id = j.id) as claimed,
        tr.id as transcript_id, tr.status as transcript_status, tr.failure_code as transcript_failure_code,
        case when tr.status in ('complete', 'terminal_failure') then coalesce(tr.completed_at, tr.updated_at) end as transcript_ended_at,
        (select count(*) from recording_transcription_source_renewals renewal where renewal.job_id = j.id) as renewal_count
    from recording_jobs j
    join recording on recording.id = j.recording_id and recording.tenant_id = j.tenant_id
    left join recording_pipelines p on p.recording_id = j.recording_id
    left join recording_reservations res on res.recording_id = j.recording_id
    left join lateral (
        select * from transcriptions tr
        where j.kind = 'transcription' and tr.recording_id = j.recording_id and tr.tenant_id = j.tenant_id and tr.deleted_at is null
        order by tr.created_at desc limit 1
    ) tr on true
), evidence_rows as (
    select j.id as job_id, 0 as at, json_strip_nulls(json_build_object(
        'kind', 'fact', 'name', 'recording.db.job', 'event_id', md5('recording.db.job:' || j.id)::uuid, 'clock_state', 'server',
        'est_server_ms', (extract(epoch from coalesce(j.terminal_at, j.updated_at)) * 1000)::bigint,
        'tenant_id', j.tenant_id, 'episode_id', j.episode_id, 'recording_id', j.recording_id, 'job_id', j.id,
        'job_kind', j.kind, 'job_state', j.state, 'error_code', (case when j.error_code ~ '^[a-z][a-z0-9_.]{0,95}$' then j.error_code when j.error_code is not null then 'unrecognized' end),
        'attempt_count', j.attempt_count, 'claimed', j.claimed, 'reservation_state', case when j.kind = 'capture' then j.reservation_state end,
        'renewal_count', case when j.kind = 'transcription' then j.renewal_count end,
        'stop_after_ms', case when j.kind = 'capture' then (extract(epoch from j.stop_requested_at) * 1000)::bigint - (extract(epoch from j.created_at) * 1000)::bigint end
    )) as body from jobs j
    union all
    select f.job_id, 1, json_build_object(
        'kind', 'fact', 'name', 'recording.db.attempt_failure', 'clock_state', 'server',
        'event_id', md5('recording.db.attempt_failure:' || f.job_id || ':' || f.fencing_generation || ':' || f.attempt_count)::uuid,
        'est_server_ms', (extract(epoch from f.failed_at) * 1000)::bigint, 'tenant_id', j.tenant_id, 'episode_id', j.episode_id,
        'recording_id', j.recording_id, 'job_id', f.job_id, 'attempt_count', f.attempt_count, 'error_code', (case when f.error_code ~ '^[a-z][a-z0-9_.]{0,95}$' then f.error_code when f.error_code is not null then 'unrecognized' end)
    ) from recording_job_attempt_failures f join jobs j on j.id = f.job_id
    union all
    select j.id, 2, json_strip_nulls(json_build_object(
        'kind', 'fact', 'name', 'transcript.db.transcript', 'event_id', md5('transcript.db.transcript:' || j.transcript_id)::uuid, 'clock_state', 'server',
        'est_server_ms', (extract(epoch from coalesce(j.transcript_ended_at, j.updated_at)) * 1000)::bigint, 'tenant_id', j.tenant_id,
        'episode_id', j.episode_id, 'recording_id', j.recording_id, 'job_id', j.id, 'transcript_status', j.transcript_status,
        'error_code', (case when j.transcript_failure_code ~ '^[a-z][a-z0-9_.]{0,95}$' then j.transcript_failure_code when j.transcript_failure_code is not null then 'unrecognized' end)
    )) from jobs j where j.transcript_id is not null
    union all
    select j.id, 3, json_build_object(
        'kind', 'fact', 'name', 'transcript.db.chunk_job', 'event_id', md5('transcript.db.chunk_job:' || a.id)::uuid, 'clock_state', 'server',
        'est_server_ms', (extract(epoch from a.updated_at) * 1000)::bigint, 'tenant_id', j.tenant_id, 'episode_id', j.episode_id,
        'recording_id', j.recording_id, 'job_id', j.id, 'artifact_kind', a.artifact_kind, 'chunk_state', a.state,
        'attempt_count', a.attempt_count, 'error_code', (case when a.error_code ~ '^[a-z][a-z0-9_.]{0,95}$' then a.error_code when a.error_code is not null then 'unrecognized' end)
    ) from jobs j join artifact_jobs a on a.transcript_id = j.transcript_id and a.tenant_id = j.tenant_id
    where a.artifact_kind in ('transcription_chunk', 'transcription_finalize') and a.error_code is not null
)
select json_build_object(
    'tenant', json_build_object('id', recording.tenant_id, 'name', recording.tenant_name),
    'items', coalesce((select json_agg(json_build_object(
        'declaration', json_build_object('kind', 'job', 'id', j.id, 'tenant', j.tenant_id, 'episode', j.episode_id, 'job_kind', j.kind,
            'window', json_build_object('from_ms', (extract(epoch from j.created_at) * 1000)::bigint, 'to_ms', (extract(epoch from case
                when j.kind <> 'transcription' or j.state <> 'succeeded' or j.transcript_id is null then j.terminal_at
                else j.transcript_ended_at end) * 1000)::bigint)),
        'rows', (select json_agg(r.body order by r.at, r.body ->> 'attempt_count', r.body ->> 'error_code', r.body ->> 'event_id') from evidence_rows r where r.job_id = j.id)
    ) order by j.created_at, j.kind) from jobs j), '[]'::json))
from recording`
