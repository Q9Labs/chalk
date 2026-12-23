# A class waits for a recorder, or was refused one

The `recording-waiting` alert means a class is running, it asked to be recorded, and for more than 3 minutes no recorder has taken it. Everything said meanwhile is lost. The class keeps its place in line, oldest first, and its recording starts by itself when a recorder is free. If the class ends first, the Recording fails with `no_recorder_free`.

The `recording-refused` alert means a class was turned away, because 60 recordings (or 600 reserved participants) already ran or waited. That class is not in line. A host can start the recording again once there is room.

## 1. See who waits and who records

Run these read-only queries against the production database.

```sql
select jobs.recording_id, jobs.state, jobs.attempt_count, jobs.created_at as asked_at, jobs.lease_owner, jobs.error_code,
  episodes.config_snapshot->'media_plane_binding'->>'node' as call_server
from recording_jobs jobs
join recording_pipelines pipelines on pipelines.recording_id = jobs.recording_id
join episodes on episodes.id = jobs.episode_id
where jobs.kind = 'capture' and jobs.state in ('pending', 'leased', 'retryable_failure')
  and pipelines.stop_requested_at is null and episodes.status = 'active'
order by jobs.created_at;

select role, admission_open, ready_capacity, reason, observed_at from recording_pool_health;
select sfu_node, state, ready, admission_open, ready_capacity, observed_at from recording_colocated_capture_workers;
select reserved_episodes, reserved_participants from recording_capacity;
```

## 2. Act on it

| What you see                                                 | What it means                              | What to do                                                                                                             |
| ------------------------------------------------------------ | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| As many `leased` rows as there are recorders                 | Every recorder is busy                     | Raise the Capture fleet's `CHALK_RECORDER_FLEET_MAX_NODES`. Each extra machine costs money only while classes need it. |
| `ready_capacity` is far below the fleet's `MAX_NODES`        | Machines do not start                      | Read the recorder fleet controller's journal on the host, and check the provider's account limit and status.           |
| Free recorders, and rows that stay `pending`                 | Recorders do not claim                     | Search the API log for claim errors, then read a recorder's journal.                                                   |
| `attempt_count` above 0 on a waiting row                     | Its recorder failed                        | Read `error_code`, and the job's rows in `recording_job_attempt_failures`.                                             |
| `reserved_episodes` near 60 with few rows in the first query | Finished recordings still hold their place | Look for recordings whose class has ended and whose reservation is still `reserved`.                                   |

## 3. Check that it is over

The first query shows no `pending` row older than 3 minutes. `recording-waiting` clears within a minute or two, and `recording-refused` 15 minutes after the last refusal.
