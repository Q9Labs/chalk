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
`cleanup_pending`. It HEADs the audio of every chunk it would revive and refuses
if any is missing, has a different size, or can't be checked. The JSON report
lists each chunk with its state, last error code and audio check.

Apply runs one statement: it leases the source back to the Transcript until two
hours past the source's expiry, the same as a first lease, moves the Transcript
to `transcribing`, and resets the unfinished chunk jobs to `retryable` with zero
attempts. If the Transcript or source changed after the checks, it reports
`changed_underneath`; rerun the dry run.

Check the result with:

```sql
select status, failure_code, completed_at from transcriptions where id = '<transcript-id>';
```

Redrive before the source expires. Once a source is past its expiry or deleted,
the audio is gone or about to be, and the command refuses.
