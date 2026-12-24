-- Run by hand and read-only, after the API went back to an earlier release (docs/managed-release.md, Recovery).
-- Recordings whose capture finished without the job that has to follow. Expected: no rows.
-- Set the time of the rollback in the line marked HERE. Each row needs the missing job added by hand before
-- sources_kept_until, when the stored sound and pictures may be deleted.
-- A tenant switched to automatic video after its class ended shows up here without a fault, so look at the tenant's
-- setting before adding a render job.
select p.recording_id, p.capture_completed_at, p.state, needed.kind as missing_job,
    p.capture_completed_at + needed.sources_kept_seconds * interval '1 second' as sources_kept_until
from recording_pipelines p
join recordings r on r.id = p.recording_id
join episodes e on e.id = r.episode_id
join tenants t on t.id = r.tenant_id
cross join lateral (
    select 'transcription' as kind, recording_transcription_source_window_seconds(e.config_snapshot) as sources_kept_seconds
    where e.config_snapshot -> 'artifact_policy' -> 'transcription' ->> 'mode' in ('automatic', 'on_demand')
    union all
    select 'render', recording_deferred_retention_seconds(e.config_snapshot)
    where t.recording_render_mode = 'automatic'
) needed
where p.capture_completed_at >= '2026-12-17 00:00+04'::timestamptz -- HERE
  and not exists (select 1 from recording_jobs j where j.recording_id = p.recording_id and j.kind = needed.kind)
order by p.capture_completed_at, needed.kind;
