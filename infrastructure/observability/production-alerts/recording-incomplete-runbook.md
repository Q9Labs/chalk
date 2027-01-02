# A class video is missing something

The `recording-incomplete` alert means a class video lost something in the last 15 minutes: a page turn, writing on a page, an AI card, pointing, or a page past the limit of the finished video. `recording-near-limit` means a video has used 80% of a limit and nothing is missing yet. Both name the Recording and go to the internal team only. The class and its sound are not affected.

## 1. See what was lost

Run this read-only query against the production database with the Recording ID from the alert.

```sql
select source, error_code, count(*), min(missed_at) as first_missed_at, max(missed_at) as last_missed_at, max(repaired_at) as last_repaired_at
from recording_capture_misses
where recording_id = '<recording ID>'
group by source, error_code
order by first_missed_at;
```

The API logs the same as `recording.capture_missed`, `recording.capture_near_limit` and `recording.capture_repaired`, and counts misses in `chalk.api.recording.capture_misses`.

## 2. Act on it

| `error_code`                 | What it means                                                      | What to do                                                                                                 |
| ---------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `55P03`                      | Another transaction held the Recording's lock for more than 200 ms | One alone needs nothing. If they repeat, find what holds the lock with `pg_blocking_pids` while it happens |
| `skipped`                    | An earlier save in the same transaction failed                     | Look at the rows of other Recordings at the same time                                                      |
| Any other five-character one | The save itself failed                                             | Look up the PostgreSQL error code and find the same time in the database log. This is a bug                |
| `limit`                      | The video reached the limit in `source` and keeps no more of that  | Nothing brings it back. Decide whether the limit is too low                                                |
| `near_limit`                 | The video has used 80% of the limit in `source`                    | Check whether the class is unusual, such as one person drawing without a pause                             |

The limits are 20,000 page turns (`presented_file`), of which scrolling may use 15,000 (`scroll`), 200,000 moments (`moments`) in 24 MiB (`moment_bytes`), of which pointing may fill 12 MiB (`pointer_bytes`), 1 MiB for one moment (`moment_size`) and 256 files in the finished video (`video_assets`).

## 3. Check that it is over

While the class is recorded, the API saves the page, the writing and the cards again within about a minute and sets `repaired_at`. What the video shows between the miss and the repair stays wrong. A miss in the last minute of a class is not repaired. The alert clears 15 minutes after the last miss.
