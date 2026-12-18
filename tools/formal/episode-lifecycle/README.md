# Episode lifecycle model

A TLA+ model of one Chalk Episode from admission to its end, with the steps that can race an end: joins, knock admissions, Leaves, deadline changes, a host pressing End and the maximum-duration end. TLC checks five rules over every order of those steps, and checks that each of seven broken variants of the code breaks its rule.

Run `./run.sh` (under a minute, Java 11 or later). CI runs it when a covered file changes.

`anchors` lists the code fragments each action mirrors; `run.sh` fails when one is gone. `breaks` lists the broken variants and the rule each must break. `findings` lists a rule the real code breaks today; `run.sh` reports it and stays green, and fails once the rule holds.

## Findings

No rule is broken today. `findings` is empty, and `tools/formal/episode-lifecycle/run.sh` still checks every rule listed in it.

`PastDeadlineGetsEnd` was a finding: `ClaimDueEpisodeDeadlines` skipped every Episode with a `maximum_episode_duration_expired` operation for the current deadline generation, whatever its status, so an end that failed 100 times (`restore_episode_active`) was never tried again. The claim now skips only an operation that has not failed. A failed one allows a new operation, keyed `maximum-duration-<generation>-retry-<n>`, after a backoff of 1, 2, 4 ... 60 minutes (the model leaves the backoff out). The `failed_end_blocks_claim` variant restores the old behavior.

## What each action covers

- `AdmitParticipant`, `RequestKnock`: `apps/api/internal/adapters/postgres/episode_lifecycle_create.go` (`AdmitParticipant` returns `ErrEpisodeNotActive` unless the Episode is `active`) and `apps/api/internal/adapters/postgres/public_episode_admission.go` (the knock request).
- `ApplyJoin`: `apps/sync/lib/chalk_sync/stateholder/postgres/lifecycle.ex` (`transaction`, `validate_lifecycle_product_state`).
- `ReserveDecision`, `FinalizeDecision`, `ReleaseDecision`: `apps/sync/lib/chalk_sync/stateholder/postgres/external_operation_planner.ex` and `apps/sync/lib/chalk_sync/stateholder/postgres/sql/external_operation_planner.ex` (`reserve_admission_decision`, `reserve_admission_request`), `apps/sync/lib/chalk_sync/stateholder/postgres/external_operation_finalizer.ex` and `apps/sync/lib/chalk_sync/stateholder/postgres/sql/external_operation_finalizer.ex` (`finalize_admission_request`, `finalize_admission_approval`, `complete_denied_admission_product`, `release_failed_acceptance`).
- `AcceptLeave`, `FinalizeLeave`, `FailLeave`, `SettleObsoleteLeave`: `apps/sync/lib/chalk_sync/stateholder/postgres/external_operation_planner.ex` (`validate_leave_acceptance`, `mark_operation_participant_leaving`), `apps/sync/lib/chalk_sync/stateholder/postgres/external_operation_finalizer.ex` (`complete_external_participant`, `restore_participant_active`, `settle_obsolete`).
- `DeadlineDue`, `SetDeadline`, `FinalizeDeadline`: `apps/api/internal/adapters/postgres/episode_control.go` (`SetDeadline`) and `apps/sync/lib/chalk_sync/stateholder/postgres/external_operation_finalizer.ex` (`validate_finalization_deadline`, `update_deadline_product`).
- `EnqueueMaximumDuration`: `apps/api/db/queries/sync_lifecycle.sql` (`ClaimDueEpisodeDeadlines`) and `apps/api/internal/adapters/postgres/episode_control.go` (`EnqueueDueEpisodeDeadlines`, `createEndReadyOperation`).
- `AcceptUserEnd`: `apps/sync/lib/chalk_sync/stateholder/postgres/external_operation_planner.ex` (`prepare_end_operation`, `mark_operation_episode_ending`).
- `CompleteEnd`, `RejectStaleEnd`: `apps/sync/lib/chalk_sync/stateholder/postgres/external_operation_finalizer.ex` (`complete_external_episode`, `complete_episode_participants`, `stale_maximum_duration?`, `settle_stale_maximum_duration`) and `apps/sync/lib/chalk_sync/stateholder/postgres/sql/lifecycle.ex`, `apps/sync/lib/chalk_sync/stateholder/postgres/sql/external_operation_finalizer.ex` (`supersede_pending_lifecycle_intents`, `complete_external_episode_admissions`).
- `EndRetriesExhausted`: `apps/sync/lib/chalk_sync/external_operation_consumer/execution.ex` (`execute_operation`, `@max_attempts`) and `apps/sync/lib/chalk_sync/stateholder/postgres/external_operation_finalizer.ex` (`restore_episode_active`).

Each action is one Postgres transaction under the Episode control row lock (`Authority.lock_control`, `for update`) and then the Episode row lock, in that order on the Sync side and on the API side. If a change splits one of these transactions, or moves a read out from under the locks, the model's atomic step is wrong and must be split too.

## Read a failure

Read every TLC result through `tools/formal/episode-lifecycle/EpisodeLifecycle.view.mjs` as the view, with a config of one person (`People = {a}`, `MaxGen = 1`) so that the chart stays small. It turns a violation into the shortest path in plain words. When everything passes, it draws how an Episode moves between "Running", "Ending" and "Ended" while a person moves between "Joining", "In the call" and "Left".

**A rule breaks on `Break = "none"`.** Tell the path the view gives, then replay it against the real code before you call it a bug. Each step maps to one transaction, so a replay is a throwaway Postgres session or a Postgres-backed test that drives those transactions in that order (run it on Instabox). If the replay shows the bug, report it with the path in Chalk's words and add the rule to `findings` until it is fixed. If the replay does not show it, the model is wrong: find the step whose guard differs from the code and fix the step.

The cases that every model shares are in [the formal models README](../README.md).

## What the model leaves out

- One generation per person. A rejoin after a Leave, entry generations and the Leave ordering of one person's sockets are covered by `sync-entry-leave-formal`, not here.
- Time as a set of facts: `due` says the current deadline has passed, and the 5-minute knock lifetime is modeled as always possible. Clock values, the scheduler's polling interval and the order of two Episodes are not modeled.
- The 100-attempt exhaustion is modeled for the end operation only. Other operations (a decision, a Leave) fail by one failure step.
- Host removal (`remove_participant`), media-plane effects of an end (room close, recording stop, webhooks) and the API's participant-lease expiry are not modeled.
- Consumer nodes, claim leases and crashes are not modeled. A step either happens or it does not.
- Bounds: 2 people and 2 deadline generations on every run. The statechart uses 1 person.
