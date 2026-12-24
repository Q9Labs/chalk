-- Recordings whose class stopped more than 15 minutes ago and whose capture is still not finished. A capture finishes in
-- seconds. A worker retries a failed finish for 24 hours after the stop, and only then does the job fail and the
-- 'recording' rule page. One count for all Tenants, so the alert names no customer.
SELECT count(DISTINCT jobs.recording_id)
FROM recording_jobs jobs
JOIN recording_pipelines pipelines ON pipelines.recording_id = jobs.recording_id
WHERE jobs.kind = 'capture' AND jobs.state IN ('pending', 'leased', 'retryable_failure')
  AND pipelines.capture_completed_at IS NULL
  AND pipelines.stop_requested_at < now() - interval '15 minutes';
