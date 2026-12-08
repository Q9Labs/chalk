# Redrive a failed transcript

`transcript-redrive` reopens a `terminal_failure` Transcript while its
transcription source audio is still retained. It keeps every completed chunk and
gives the dead-lettered and cancelled chunk jobs fresh attempts. The dispatcher
then transcribes those chunks and the finalizer runs as usual once the last one
completes, so the tenant gets the normal `transcript.completed` webhook.

Inject `CHALK_DATABASE_URL` and the `CHALK_R2_*` settings through the operator
environment, never in arguments or logs.

## Inspect, then apply

```sh
(cd apps/api && go run ./cmd/transcript-redrive <transcript-id>)
(cd apps/api && go run ./cmd/transcript-redrive --apply <transcript-id>)
```

The default is a dry run on a read-only session. It refuses a Transcript that
isn't `terminal_failure`, or whose source is deleted, expired or no longer
`cleanup_pending`. It also refuses while a source deletion is in flight: a
source cleanup job that is leased, or was claimed in the last ten minutes, may
hold a signed DELETE URL that nothing can revoke. It HEADs the source manifest
and the audio of every chunk it would revive and refuses if any is missing, has
a different size, or can't be checked. The JSON report lists the manifest check
and each chunk with its state, attempts, last error code and audio check.

Apply runs one statement. It locks the source's cleanup jobs and rechecks that
none is in flight, leases the source back to the Transcript until two hours past
the source's expiry (the same as a first lease), withdraws the source deletions
that were queued but not claimed, moves the Transcript to `transcribing`, and
gives each unfinished chunk job four more attempts. Attempt counts are kept and
the limit raised, because chunk result objects are keyed by attempt number;
restarting the count would collide with results earlier attempts uploaded and
hide them from cleanup. A chunk already within four attempts of the limit of 32
is refused as `attempts_exhausted`. If the Transcript or source changed after
the checks, it reports `changed_underneath`; rerun the dry run.

Check the result with:

```sql
select status, failure_code, completed_at from transcriptions where id = '<transcript-id>';
```

Redrive before the source expires. Once a source is past its expiry or deleted,
the audio is gone or about to be, and the command refuses.
