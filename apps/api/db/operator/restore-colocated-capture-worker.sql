-- Undoes revoke-colocated-capture-worker.sql for one SFU node.
--
--   psql "$URL" -v ON_ERROR_STOP=1 -v environment=production -v node=sgp1-a -f apps/api/db/operator/restore-colocated-capture-worker.sql
--
-- The worker stopped when it was revoked, so start it again afterwards: the next release does, or on the node
-- `systemctl --user -M chalk-sfu@ restart chalk-recorder-capture`. It takes captures once it reports ready.
update recording_colocated_capture_workers
set state = 'active', revoked_at = null, updated_at = now()
where environment = :'environment' and sfu_node = :'node' and state = 'revoked'
returning environment, sfu_node, worker_id, state;
