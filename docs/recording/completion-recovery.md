# Recover Recording completion

A stopped Capture gets three automatic completion attempts. After an operator
fixes a transient completion fault, the operator can grant **one extra attempt**
while the source is retained. The grant does not restart Capture, reset counters
or change the automatic cap. It is not a public endpoint: the command uses
privileged database access.

Run it from `apps/api` with `CHALK_DATABASE_URL` and the `CHALK_R2_*` storage
settings in the environment (see `apps/api/cmd/recording-recover` for the flags):

```sh
go run ./cmd/recording-recover \
  --tenant-id "$TENANT_ID" \
  --recording-id "$RECORDING_ID" \
  --request-id "$RECOVERY_REQUEST_ID" \
  --operator "$OPERATOR_IDENTITY" \
  --reason 'Completion fault repaired'
```

Look first with `--dry-run`. It needs only the two IDs, checks every rule and
every stored piece, changes nothing, and answers `would be accepted` or
`refused by rule <name>`. Both runs need the release that added migration
`20261225090000`.

## What it accepts

- **Three failed attempts.** The host stopped the Recording and the recorder
  confirmed it, or the class ended, which is a stop as well.
- **No attempt at all, with media stored.** Earlier releases ended a Capture on
  its tenth attempt, also in the middle of a class, and left its pieces behind.
  Such a Capture gets the three automatic completion attempts.
- **Either of these after Sync cleaned up.** Sync deletes its rows seven days
  after a class ends. The Recording then reads who came and went from its
  capture plans. Chat, whiteboard changes, new names and raised hands from after
  the Recording began are gone, so the video does not show them.

A Recording whose stop the recorder did not confirm ends as `partial`.

| Rule that refuses                                   | Meaning                                                                  |
| --------------------------------------------------- | ------------------------------------------------------------------------ |
| `not_found`, `recording_deleted`                    | No such Recording for this Tenant, or it was deleted                     |
| `already_requested`                                 | It already had its one recovery                                          |
| `already_finished`                                  | The Capture is complete                                                  |
| `capture_not_given_up`                              | A recorder works on it or will                                           |
| `never_started_recording`                           | The Capture never became ready                                           |
| `class_still_running`                               | Nothing stopped it, or Sync's row is missing and the class has not ended |
| `source_expired`                                    | The pieces are past their retention                                      |
| `no_media_stored`, `source_missing`                 | There is nothing to finish                                               |
| `automatic_attempts_unused`                         | Only one or two attempts ran                                             |
| `stop_not_confirmed`                                | The class goes on, or Sync still waits for the stop                      |
| `not_finishable`                                    | No worker could claim it, for example because its key is gone            |
| `source_inspection_failed`, `source_facts_mismatch` | A piece could not be read, or its size or checksum differs               |

## Requests

Use a fresh UUID for the first request. To replay after an uncertain response,
keep the UUID, operator and reason unchanged: the replay succeeds without new
work. A different request for the same Recording is refused, even if the first
recovery failed. A failed or expired recovery stays terminal and gets no new
budget.

Recovery refuses an expired source, a missing object or a failed storage
inspection. Every bundle must still exist at its recorded size and checksum.
The source deadline is the earlier of the stop request and the Capture's failure,
plus the Episode's Recording retention, and recovery never renews it. Raise `--timeout` for a long Recording
over a slow link.

Success means the attempt is queued, not that completion worked. Follow the job
in the API logs and Sync spans in [observability](../observability.md). Every
grant is stored in the append-only `recording_completion_recoveries` table. A
runtime rollback must keep that migration.
