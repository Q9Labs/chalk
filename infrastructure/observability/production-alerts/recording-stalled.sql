-- Running classes that are not being recorded, because every attempt fails before it stores media. After ten such attempts
-- in a row a capture tries only once every five minutes. The attempt that runs right now has not failed yet, so it does not
-- count, and the first media it stores takes the class off this list. One row per Recording, so each pages once.
SELECT jobs.recording_id::text
FROM recording_jobs jobs
JOIN recording_pipelines pipelines ON pipelines.recording_id = jobs.recording_id
WHERE jobs.kind = 'capture' AND jobs.state IN ('pending', 'leased') AND pipelines.stop_requested_at IS NULL
  AND recording_capture_idle_attempts(jobs.id) - (jobs.state = 'leased')::integer >= jobs.attempt_limit
ORDER BY 1;
