# Recording pipeline model

A TLA+ model of one Chalk recording as it moves across Sync and the API: the Sync `sync_recordings` row, the API `recording_pipelines` row, the capture job lease and the capture nodes that claim it, the segments they write, and the Episode end that stops it all. TLC checks that only the live lease holder writes segments, that no claim steals a live lease or starts a fresh capture after a stop, that segments freeze when capture completes, that a lost final segment is always marked salvaged, and that an ended Episode leaves no recording running.

Run `./run.sh` (a few minutes, Java 11 or later). CI runs it when a covered file changes.

`anchors` lists the code fragments each action mirrors; `run.sh` fails when one is gone. `breaks` lists the broken variants and the rule each must break.

## What the code does not promise

Read this before you "fix" a rule. These behaviors are real, and the model records them as they are.

- Before the Episode ends, nothing guarantees that a started recording leaves "starting" or "recording". A capture job that failed after its reservation ended is never claimed again (the claim needs a live reservation, or a completion-only attempt that only a stop opens) and is never expired (`ExpireRecordingReservations` needs attempt count 0 and a `reserved` pipeline). The pipeline stays `retryable_failure` and Sync's row stays "recording" until the Episode ends, which is why `EndedEpisodeLeavesNoRunningRecording` starts at the Episode end and not before. The Episode deadline bounds it.
- `deleted` is unreachable in production: no caller of `Service.ReleaseReservation` exists, so the model has no `deleted` state.

## What each action covers

- `AcceptStart`, `DispatchStart`: `prepare_recording` for `:start_recording` in `apps/sync/lib/chalk_sync/stateholder/postgres/external_operation_planner.ex`, then `dispatch` in `apps/sync/lib/chalk_sync/external_operation_consumer.ex`, which calls `recordingorchestrator` `Controller.Start` and the `CreateRecordingReservation` query.
- `CaptureReadyFact`, `CaptureFailedFact`: `recording_capture_ready` and `recording_capture_failed` in `apps/sync/lib/chalk_sync/stateholder/postgres/external_operation_finalizer.ex`, and `capture_source_pending?` in `apps/sync/lib/chalk_sync/stateholder/postgres/recording.ex`.
- `AcceptManualStop`, `DispatchManualStop`: `prepare_recording` for `:stop_recording` and `accept_recording_stop` in the planner SQL, then the `RequestRecordingStop` query. `stop_operation_id` keeps the first stop.
- `AcceptEnd`, `DispatchEndStop`, `FinalizeEnd`: `prepare_end_operation` and `lock_active_recording_for_end` (planner), `invoke_end_cleanup` and `end_recording_call` in `apps/sync/lib/chalk_sync/external_operation_consumer.ex` with `recordingExecutionFailure` in `apps/api/internal/providerbridge/sfu_executor.go`, and `finalize_confirmed_operation` and `complete_external_episode_recordings` in the finalizer.
- `PublishCaptureStopped`, `ApplyCaptureStopped`, `ApplyDeadlineStop`: the capture-stopped publication in the recording lifecycle (`recording_publish_completed_capture_stop`, `deadlineStop`), and `validate_capture_stopped` and `prepare_capture_stopped` in `apps/sync/lib/chalk_sync/stateholder/postgres/recording.ex` with the Episode reducer.
- `Claim`: the `ClaimRecordingJob` query in `apps/api/db/queries/recording_pipeline.sql`. Every guard in `ClaimGuard` is an anchor.
- `NodeReady`, `NodeAllocate`, `NodeCommit`: `SetRecordingCaptureReadyAt`, `ReserveRecordingBundleAllocation`, `InsertRecordingBundleAllocation`, `CommitRecordingBundleAllocation` and `InsertRecordingBundle` (`apps/api/db/queries/recording_key_object_authority.sql` and `apps/api/db/queries/recording_pipeline.sql`).
- `NodeComplete`, `NodeFail`, `NodeRelinquish`: `CompleteCaptureRecordingJob`, `FailRecordingJob`, `RelinquishCaptureRecordingJob`.
- `LeaseExpires`, `Recover`, `ExpireReservation`: the clock, `RecoverExpiredRecordingJobs` (both clauses) and `ExpireRecordingReservations`.
- `RenderStart`, `RenderCommit`, `RenderFails`: `RequestDeferredRecordingRender`, the render claim and `CommitRecordingArtifact`.
- `ReservationEnds`, `SalvageDeadlinePasses`: time.

Each action is one Postgres transaction that reads and writes both services' rows, because Sync and the API share one database and the API's SQL reads `sync_recordings` and `sync_external_operations`. If a change splits one of these transactions, or lets a service decide from a stale read across two transactions, the model's atomic step is wrong and must be split too.

## Run options and evidence

`run.sh --tlc` skips the anchors. Set `FORMAL_OUT` to keep the TLC logs in a folder you choose; the last line prints the folder.

Real code breaks, shown once: each variant in `breaks` mirrors an edit of the SQL. The Go tests in `apps/api/internal/adapters/postgres/recording_pipeline_formal_integration_test.go` run on a real Postgres and fail on these edits of `apps/api/internal/adapters/postgres/sqlc/recording_pipeline.sql.go`:

- `write_ignores_expiry`: dropping `lease_expires_at > now()` from `insertRecordingBundle` fails `TestRecordingBundleWriteNeedsLiveLeaseOfRunningCapture`.
- `claim_ignores_job_state`: the claim has two guards for this, `recording_jobs.state = 'pending'` and the pipeline state in `reserved` or `retryable_failure` (in both the `candidate` and the `pipeline` step). Dropping one alone changes nothing a test can see. Dropping all three makes a second worker take a live lease, and `TestRecordingClaimDoesNotStealLiveLease` fails.
- `claim_ignores_stop`: the claim has four stop guards (two on `stop_requested_at`, one on `stop_operation_id`, and the `pipeline` step's `stop_operation_id is null`). Dropping them all starts a fresh capture after a stop, and `TestRecordingClaimStartsNoFreshCaptureAfterStop` fails. Any one guard is enough, so the model treats them as one guard.
- `segment_after_complete`: no real-code edit shows it. The database lease constraints forbid a lease on a succeeded job, so `lease_token` already refuses a late segment and `state = 'leased'` is a second guard on the same case. The model keeps the variant for the case where someone removes the constraint and this clause together.
- `limit_ends_capture` and `limit_stops_claims`: `TestCaptureRecordsAgainAfterFifteenMinutesWithoutMedia` fails on the SQL that applied the limit to captures.
- The other four variants (`write_ignores_fence`, `salvage_not_flagged`, `recover_skips_stopped`, `end_skips_recording_stop`) were not replayed against scratch breaks of the real code.

## Read a failure

Read every TLC result through `tools/formal/recording-pipeline/RecordingPipeline.view.mjs` as the view so that states and steps use the words of a host who records a call. The real model has about 340 thousand states, which is over the chart budget, so draw a chart only for a rule that breaks. To see one, set `Break` in a copy of the cfg to a variant from `breaks` and use a small bound (`Nodes = {n1}`, `TryLimit = 1`, `MaxSegments = 1`).

**A rule breaks on `Break = "none"`.** Tell the path the view gives, then replay it against the real code before you call it a bug. Each step maps to one transaction, so a replay is a throwaway Postgres-backed Go test that drives those queries in that order. If the replay shows the bug, report it with the path in Chalk's words and leave the rule as it is. If the replay does not show it, the model is wrong: find the step whose guard differs from the code and fix the step. When a `PROPERTY` breaks with a path that ends in a state that repeats forever, ask first whether the code bounds that state some other way, such as the Episode deadline, before you call it a bug. `EndedEpisodeLeavesNoRunningRecording` exists because two earlier rules, "a started recording always leaves starting" and "a stopped one always leaves stopping", broke only for that reason.

The cases that every model shares are in [the formal models README](../README.md).

## What the model leaves out

- One recording in one Episode, and one capture job with its pipeline. Several recordings per Episode, retries of a start with a new key, and the reservation capacity limit (`LockRecordingCapacity`) are not modeled.
- Rendering is three steps (start, commit, fail). The decode, key and object-storage work, deferred artifacts and the data key are left out.
- Segments are a count up to `MaxSegments`. Their contents, bundle tokens and the allocation hash fences are not modeled.
- Time is a few events: a lease expires, the reservation ends, the salvage deadline passes. There are no durations, no heartbeats (a heartbeat only extends a live lease, so it changes nothing here) and no clock skew between the nodes and the database.
- The Sync side is the recording row and the start, stop and end operations. The Episode reducer's other states, the live-roster fanout and the webhook are left out.
- `deleted` and `cancelled` pipeline states are not modeled, because no production path reaches them.
- Bounds: 2 capture nodes, an attempt limit of 2 and at most 2 segments on every run. A third node and a larger attempt limit are not checked.
