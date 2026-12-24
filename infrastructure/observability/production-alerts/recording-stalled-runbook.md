# A running class is not being recorded

The `recording-stalled` alert means a class is running and ten attempts in a row to record it stored no media. Chalk goes on with one attempt every five minutes until the class ends. The alert names the Recording, comes once for each, and clears within five minutes after an attempt stored media or the class ended.

What was stored before the fault is safe. It becomes a partial recording when the class ends.

## 1. See what fails

Run this read-only query against the production database with the Recording ID from the alert.

```sql
select jobs.state, jobs.attempt_count, jobs.available_at as next_try_at, failure.failed_at, failure.error_code, failure.error_detail, failure.lease_owner
from recording_jobs jobs
left join recording_job_attempt_failures failure on failure.job_id = jobs.id
where jobs.kind = 'capture' and jobs.recording_id = '<recording ID>'
order by failure.failed_at desc
limit 12;
```

## 2. Act on it

| What you see                                                                   | What it means                                            | What to do                                                                                                                            |
| ------------------------------------------------------------------------------ | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `error_detail` speaks of waiting for a MID or a track, and the class is silent | Nobody sends a microphone, camera or screen              | Nothing. The next attempt after somebody starts sending records the class                                                             |
| The same, but people are speaking                                              | The recorder does not get the media from the call server | Read the journal of the call server and of the recorder beside it                                                                     |
| `error_detail` names a 4xx or 5xx answer or a timeout                          | The API or the object store refuses or fails             | Search the API log for the Recording ID and fix that error                                                                            |
| All failures have the same `lease_owner`                                       | One recorder is at fault                                 | Take its node's recorder out with `apps/api/db/operator/revoke-colocated-capture-worker.sql`. A separate machine then takes the class |

## 3. Check that it is over

The query shows a new attempt without a failure, and the alert clears within five minutes.
