-- Recordings whose class video lost something in the last 15 minutes, and those that came near a limit. Chalk keeps one
-- row per loss in recording_capture_misses, and only one per Recording and limit. One row per Recording here, so each
-- pages once.
SELECT recording_id::text, bool_or(error_code <> 'near_limit') AS lost, bool_or(error_code = 'near_limit') AS near_limit
FROM recording_capture_misses
WHERE missed_at > now() - interval '15 minutes'
GROUP BY recording_id
ORDER BY 1;
