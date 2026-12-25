-- Classes losing their recording to a lack of recorders, over all Tenants, so the alert names no customer.
-- waiting: a running class whose recording no recorder has taken for more than three minutes. An automatic recording
-- waits from the moment somebody's media is confirmed, and one that lost its recorder from the moment its next attempt is due.
-- refused: a class that was refused its recording in the last 15 minutes because too many already ran or waited.
SELECT (
  SELECT count(*)
  FROM recording_jobs jobs
  JOIN recording_pipelines pipelines ON pipelines.recording_id = jobs.recording_id
  JOIN episodes ON episodes.id = jobs.episode_id
  CROSS JOIN LATERAL (
    SELECT min(published.completed_at) AS first_at
    FROM sync_publication_grant_reservations published
    WHERE published.tenant_id = jobs.tenant_id AND published.episode_id = jobs.episode_id
      AND published.status = 'confirmed' AND published.control_revision IS NOT NULL
  ) media
  WHERE jobs.kind = 'capture' AND jobs.state IN ('pending', 'retryable_failure')
    AND pipelines.stop_requested_at IS NULL AND episodes.status = 'active'
    AND CASE
      WHEN jobs.attempt_count > 0 THEN greatest(jobs.updated_at, jobs.available_at)
      WHEN episodes.config_snapshot->'artifact_policy'->'recording'->>'mode' IS DISTINCT FROM 'automatic' THEN jobs.created_at
      WHEN media.first_at IS NOT NULL THEN greatest(jobs.created_at, media.first_at)
    END < now() - interval '3 minutes'
) AS waiting, (
  SELECT count(*)
  FROM sync_recordings
  WHERE status = 'failed' AND failure_code = 'recording_capacity_unavailable'
    AND completed_at >= now() - interval '15 minutes'
) AS refused;
