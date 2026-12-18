# Sync entry and Leave ordering model

A TLA+ model of how Sync orders one person's socket entries against their Leave: only the newest confirmed entry may Leave, a newer issued entry defers that Leave, a newer confirmed entry supersedes it, and a claimed Leave blocks new entries. TLC checks four rules over every order of those steps, and checks that each of six broken variants of the code breaks its rule.

Run `./run.sh` (about 10 seconds, Java 11 or later). CI runs it when a covered Sync file changes.

`anchors` lists the code fragments each action mirrors; `run.sh` fails when one is gone. `breaks` lists the broken variants and the rule each must break.

## What each action covers

- `AdmitNewEntry`: `apps/sync/lib/chalk_sync/stateholder/postgres/join_seats.ex` (`admit_entry`, `allocate_entry`, `validate_entry_dispatch`) and `apps/sync/lib/chalk_sync/stateholder/postgres.ex` (`admit_entry`).
- `IssueLeaseExpires`: `allocate_entry` in `apps/sync/lib/chalk_sync/stateholder/postgres/join_seats.ex` sets `issued_entry_expires_at` 120 seconds ahead.
- `ClaimEntry`: `apps/sync/lib/chalk_sync/stateholder/postgres/lifecycle.ex` (`transaction`) and `apps/sync/lib/chalk_sync/stateholder/postgres/join_seats.ex` (`claim_entry`).
- `AcceptLeave`: `apps/sync/lib/chalk_sync/stateholder/postgres/external_operation_planner.ex` (`accept_transaction`, `prepare_operation` for `:participant_leave`, `validate_leave_acceptance`, `persist_operation_acceptance`, `mark_operation_participant_leaving`, `finalize_local_leave`), `apps/sync/lib/chalk_sync/stateholder/postgres/join_seats.ex` (`validate_leave`, `prepare_leave`) and `apps/sync/lib/chalk_sync/stateholder/postgres/sql/external_operation_planner.ex` (`mark_participant_leaving`).
- `ConsumerClaim`: `apps/sync/lib/chalk_sync/stateholder/postgres/sql/external_operation_claims.ex` (`claim_local_operations`, `claim_operations_where`).
- `ConsumerPrepare`: `apps/sync/lib/chalk_sync/external_operation_consumer.ex` (`execute_operation`, `dispatch_with_context`, `prepare_entry_leave`), `apps/sync/lib/chalk_sync/stateholder/postgres.ex` (`prepare_entry_leave`) and `apps/sync/lib/chalk_sync/stateholder/postgres/join_seats.ex` (`prepare_leave`).
- `ConsumerFinalize`: `apps/sync/lib/chalk_sync/stateholder/postgres/external_operation_finalizer.ex` (`finalize_transaction`, `finalize_pending_operation`, `finalize_external_fact`, `complete_external_participant`) and `apps/sync/lib/chalk_sync/stateholder/postgres/sql/external_operation_finalizer.ex` (`complete_external_participant`).
- `ConsumerAbandons`: `prepare_entry_leave` maps errors to `:pending`; a node crash, a timeout or a failed transaction also abandons a claim.

Each action is one Postgres transaction under the Episode control row lock (`Authority.lock_control`, `for update`). The one exception is `ConsumerClaim`, which locks only the operation row (`for update skip locked`) and writes only `attempt_count` and the 60-second claim lease. `AdmitNewEntry` reads that count under the control lock, so a claim that commits mid-admission orders the same as one that commits after it. If a change splits one of these transactions, or moves a read out from under the control lock, the model's atomic step is wrong and must be split too.

## Run options and evidence

`run.sh --deep` adds 5 entry generations and 3 consumer nodes, a few seconds more. The full TLC logs go to the folder that the last line prints.

CI runs `tools/formal/sync-entry-leave/run.sh` as the `formal-sync` Gate lane when a covered file or this model changes; the paths are `formalSyncPaths` in `scripts/gates/chalk-gate-plan.mjs`.

## Read a failure

Read every TLC result through `tools/formal/sync-entry-leave/EntryLeave.view.mjs` as the view so that states and steps use the words of a person in the call. It turns a violation into the shortest path in plain words. When everything passes, it draws how a person moves between "In the call", "Leave waits for the newer tab", "Leave finishing" and "Left".

**A rule breaks on `Break = "none"`.** Tell the path the view gives, then replay it against the real code before you call it a bug. Each step maps to one transaction, so a replay is a throwaway Postgres-backed test you write that drives those transactions in that order (run it on Instabox). If the replay shows the bug, report it with the path in Chalk's words and leave the rule as it is. If the replay does not show it, the model is wrong: find the step whose guard differs from the code and fix the step.

The cases that every model shares are in [the formal models README](../README.md).

## What the model leaves out

- One participant generation. A rejoin after Leave (a new generation) and leave cleanup's media fences (`remove_participant` with `departureOperationId`, `PublicationFences`) are not modeled.
- Entry ownership in enforced mode. Compatibility mode (`sync_entry_rollout.enforced = false`, entry generation `nil`) is not modeled.
- The person starts joined with entry 1 confirmed. Admission requests, the `joining` state, `reconcile_applied_join` and legacy seats are not modeled.
- Host removal (`remove_participant`), Episode end, and the API's participant-lease expiry are not modeled. They also mark a person leaving or left.
- The issue lease is one boolean that time can turn off and a new entry turns on. The 100-attempt exhaustion of a Leave is left out, because once Sync claims a Leave no entry can refresh the 120-second lease, so a deferred Leave becomes ready long before 100 claims of 60 seconds each.
- Consumer nodes may claim the same Leave at any time, which covers a page that outlasts the 60-second claim lease.
- Bounds: 3 entry generations and 2 consumer nodes on every run, and 5 and 3 with `--deep`.
