# A recording does not finish

The `recording-finish` alert means a class stopped more than 15 minutes ago and its recording is still not finished. Every piece may be stored already; what fails is the last step, in which a capture worker asks the API to complete the recording. The worker repeats it with growing waits, up to every ten minutes, for 24 hours after the stop. Then the job fails, the class has no video, and the `recording` rule pages.

There is no harm in waiting while you look for the cause, as long as the 24 hours have not passed.

## 1. See what fails

Run this read-only query against the production database. It lists each recording that is stuck, how long is left, and what the last try reported.

```sql
select jobs.recording_id, jobs.state, jobs.attempt_count, jobs.available_at as next_try_at,
  pipelines.stop_requested_at + interval '24 hours' as gives_up_at, failure.failed_at, failure.error_code, failure.error_detail
from recording_jobs jobs
join recording_pipelines pipelines on pipelines.recording_id = jobs.recording_id
left join lateral (
  select * from recording_job_attempt_failures f where f.job_id = jobs.id order by f.failed_at desc limit 1
) failure on true
where jobs.kind = 'capture' and jobs.state in ('pending', 'leased', 'retryable_failure')
  and pipelines.capture_completed_at is null and pipelines.stop_requested_at < now() - interval '15 minutes';
```

## 2. Act on it

| What you see                                   | What it means                                  | What to do                                                                                                                                  |
| ---------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `error_detail` names a 5xx answer or a timeout | The API or its database fails while completing | Search the API log for the recording ID and fix that error. The next try finishes the recording.                                            |
| `error_detail` names a 4xx answer              | The API refuses this recording                 | It gets three such tries. Compare the refusal with the last release, and roll back if the release caused it.                                |
| No failure row, and `next_try_at` has passed   | No worker takes the job                        | Check that a capture worker is up and ready: the `recorder fleet pool` lines in the API log, then the worker's journal on the call servers. |
| No failure row, and the job is `leased`        | A worker is still saving pieces                | Read its journal. It waits up to ten minutes for the API and then hands the recording on.                                                   |

## 3. Check that it is over

The query returns no row, and the alert clears within a minute or two. The video and the transcript then follow as usual.
