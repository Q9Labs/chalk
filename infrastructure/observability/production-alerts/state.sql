WITH failures AS (
  SELECT CASE jobs.kind WHEN 'capture' THEN 'recording' ELSE 'export' END AS rule,
    jobs.tenant_id, jobs.recording_id::text AS item,
    CASE WHEN jobs.kind = 'render' THEN pipelines.capture_completed_at +
      recording_deferred_retention_seconds(episodes.config_snapshot) * interval '1 second'
    END AS expires_at,
    -- Set on a late transcript only: the speech provider is refusing its audio for credit or rate limit.
    false AS refused
  FROM recording_jobs jobs
  LEFT JOIN recording_pipelines pipelines ON pipelines.recording_id = jobs.recording_id
  LEFT JOIN episodes ON episodes.id = jobs.episode_id
  WHERE (jobs.kind = 'capture' AND jobs.state = 'terminal_failure'
      AND jobs.terminal_at >= now() - interval '15 minutes'
      -- A call nobody brought media into has nothing to record, so its capture failing is not a lost class.
      AND NOT ((jobs.error_code IS NOT DISTINCT FROM 'capture_empty'
          AND NOT EXISTS (SELECT 1 FROM participant_media_sessions sessions
            WHERE sessions.tenant_id = jobs.tenant_id AND sessions.episode_id = jobs.episode_id
              AND sessions.connected))
        -- Since #1966 an automatic capture is claimable only after a confirmed publication, so its stop before the
        -- claim with no publication is a silent call. A manual capture is claimable at once, and an automatic one
        -- with a publication should have been claimed, so those still page.
        OR (jobs.error_detail IS NOT DISTINCT FROM 'stage=capture_start outcome=stopped_before_claim error_class=none'
          AND episodes.config_snapshot->'artifact_policy'->'recording'->>'mode' IS NOT DISTINCT FROM 'automatic'
          AND NOT EXISTS (SELECT 1 FROM sync_publication_grant_reservations published
            WHERE published.tenant_id = jobs.tenant_id AND published.episode_id = jobs.episode_id
              AND published.status = 'confirmed' AND published.control_revision IS NOT NULL))))
    OR (jobs.kind = 'render' AND (
      (jobs.state = 'terminal_failure' AND jobs.terminal_at >= now() - interval '15 minutes')
      OR (jobs.state IN ('pending', 'leased', 'retryable_failure')
        AND jobs.created_at < now() - interval '14 hours')))
  UNION ALL
  SELECT 'recording-stop', recordings.tenant_id, recordings.recording_id::text, NULL::timestamptz, false
  FROM sync_recordings recordings
  JOIN recording_pipelines pipelines ON pipelines.tenant_id = recordings.tenant_id
    AND pipelines.recording_id = recordings.recording_id
  WHERE recordings.status = 'stopping'
    AND pipelines.capture_completed_at < now() - interval '2 minutes'
  UNION ALL
  SELECT 'transcript', tenant_id, recording_id::text, source_expires_at, EXISTS (SELECT 1 FROM artifact_jobs chunks
      WHERE chunks.transcript_id = transcriptions.id AND chunks.state IN ('pending', 'leased', 'retryable')
        AND chunks.error_code IN ('provider_payment_required', 'provider_rate_limited'))
  FROM transcriptions
  WHERE (status = 'terminal_failure' AND updated_at >= now() - interval '15 minutes')
    OR (status IN ('preparing', 'transcribing', 'verifying', 'retryable_failure')
      AND created_at < now() - interval '30 minutes')
  UNION ALL
  -- Work no worker has picked up: the render fleet scales from zero on this demand, so a job that waits this long
  -- means the fleet is not creating nodes or they cannot claim.
  SELECT 'unclaimed-work', jobs.tenant_id, jobs.id::text,
    CASE jobs.kind
      -- No transcript row exists until a worker prepares the source, so the deadline comes from the capture and its renewals.
      WHEN 'transcription' THEN recording_transcription_source_expires_at(jobs.recording_id, pipelines.capture_completed_at, episodes.config_snapshot)
      ELSE pipelines.capture_completed_at + recording_deferred_retention_seconds(episodes.config_snapshot) * interval '1 second'
    END, false
  FROM recording_jobs jobs
  LEFT JOIN recording_pipelines pipelines ON pipelines.recording_id = jobs.recording_id
  LEFT JOIN episodes ON episodes.id = jobs.episode_id
  WHERE jobs.kind IN ('render', 'transcription') AND jobs.state IN ('pending', 'retryable_failure')
    AND jobs.available_at < now() - interval '30 minutes'
  UNION ALL
  SELECT 'webhook', tenant_id, id::text, NULL::timestamptz, false
  FROM webhook_deliveries
  WHERE state = 'exhausted' AND terminal_at >= now() - interval '15 minutes'
), subjects AS (
  SELECT id::text AS tenant, name FROM tenants
  UNION ALL SELECT '', ''
), rules AS (
  SELECT unnest(ARRAY['recording', 'recording-stop', 'export', 'transcript', 'unclaimed-work', 'webhook']) AS rule
)
SELECT rules.rule, subjects.tenant, subjects.name, count(DISTINCT failures.item),
  min(failures.expires_at), count(*) FILTER (WHERE failures.item IS NOT NULL AND failures.expires_at IS NULL),
  count(DISTINCT failures.item) FILTER (WHERE failures.refused)
FROM subjects CROSS JOIN rules
LEFT JOIN failures ON failures.tenant_id::text = subjects.tenant AND failures.rule = rules.rule
GROUP BY rules.rule, subjects.tenant, subjects.name;
