-- Turns colocated capture off for one SFU node at once, without restarting anything and without touching a live call.
--
--   psql "$URL" -v ON_ERROR_STOP=1 -v environment=production -v node=sgp1-a -f apps/api/db/operator/revoke-colocated-capture-worker.sql
--
-- New captures of the node's Episodes go to the on-demand fleet straight away, without waiting for the grace. A capture
-- the worker already holds goes to the fleet once its lease lapses, so that Recording has a gap of about one lease. The
-- worker stops at its next request (exit 78) and stays down, and no API restart or release reactivates the row. It
-- prints the revoked row; no row means the environment or node is wrong. restore-colocated-capture-worker.sql undoes it.
update recording_colocated_capture_workers
set state = 'revoked', revoked_at = coalesce(revoked_at, now()), ready = false, admission_open = false, ready_capacity = 0, updated_at = now()
where environment = :'environment' and sfu_node = :'node'
returning environment, sfu_node, worker_id, state, revoked_at;
