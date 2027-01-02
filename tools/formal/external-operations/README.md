# Sync external-operation queue model

A TLA+ model of how Sync takes a media source away from a person and how it grants one: role transitions (`role_transition_source_stop`), publication grants and fences, `remove_participant` and end-Episode operations, and the provider-lane consumer in `apps/sync` that claims an operation, calls the SFU and finalizes in a separate transaction. It also follows a removal into the API and the SFU, which revoke the source and then close the person's session. TLC checks its rules over every order of those steps, with nodes that can stop, claims that expire, requests that expire and provider answers that arrive late or never.

Run `./run.sh` (about 2 minutes on the Mac mini, Java 11 or later; `--deep` adds a third attempt and a fifth control revision). CI runs it when a covered Sync file changes.

- `ExternalOperations.tla` and `ExternalOperations.cfg` are the model and its base settings. Each run picks one operation (`rt`, `rem` or `end`), because all three at once is more than the model can enumerate.
- `anchors` lists the code fragments each action mirrors; `run.sh` fails when one is gone.
- `breaks` lists the broken variants of the code and the rule each must break.
- The three bugs the model found are fixed. `breaks` keeps each as a broken variant, and `apps/sync/test/chalk_sync/external_operations_findings_test.exs` tests each against the real code and Postgres.
- `ExternalOperations.chart.cfg` and `ExternalOperations.view.mjs` give `/statechart` the words of a person in the call, to read a failing run.

## Findings

The model found three bugs in the real code, and all three are fixed. Each is kept as a broken variant in `tools/formal/external-operations/breaks`, so the check proves it would catch the bug again, and each has a regression test in `apps/sync/test/chalk_sync/external_operations_findings_test.exs`.

- **F-A, `DemotedPublishesOnlyWhileCleanupRuns`.** A speaker who is publishing asks for a second grant. While that request is open a host takes publishAudio away, which starts a source-stop child. The SFU refuses the second grant. `complete_publication_grant` sees a failed grant that needs cleanup and settles the pending child as applied without calling the SFU. The first grant is still live and nothing will revoke it. Fix: the child stays pending and revokes the first grant (variant `grant_settles_stop`).
- **F-B, `GivingUpLeavesNothingLive`.** A host takes publishAudio away from a speaker who is publishing. The SFU gives no clear answer to the source stop for 100 attempts, so Sync fails the child with `retry_exhausted`. The role change stays committed, the child is failed and the SFU still holds the source. Fix: a source stop never gives up. It stays pending and is retried until the SFU confirms, because the role change has already taken effect (variant `rt_gives_up`). A stop whose target is gone settles as applied.
- **F-C, `DemotedPublishesOnlyWhileCleanupRuns`.** The Live Episode process reserves a grant and stops before it calls the SFU. The reservation expires. A host takes publishAudio away, and Sync sees an expired reservation and no live source, so it starts no cleanup. The restarted process asks again with the same operation id, gets the expired row back, and the SFU grants the source. The speaker publishes without publishAudio and `complete_publication_grant` only reports `cleanup_required`. Fix: the reservation lookup skips an open row that has expired, so the insert replaces it with a new row and a new revision, which `assign_roles` then sees (variant `resend_expired`).

Run the regression tests with `cd apps/sync && scripts/with-reliability-postgres bash -c 'cd apps/sync && mix test test/chalk_sync/external_operations_findings_test.exs'` from the repository root (Elixir and Docker).

Because a source stop never gives up, `OperationsSettle` for it assumes the SFU answers a source stop it receives often enough (strong fairness on `HearsAnswer`). If the SFU never answers, the stop stays pending and every attempt logs a warning.

## What each action covers

- `Reserve`: `apps/sync/lib/chalk_sync/stateholder/postgres/publication_grants.ex` (`reserve_transaction`, `validate_capability`) and `apps/sync/lib/chalk_sync/stateholder/postgres/sql/publication_grants.ex` (the reservation insert with a 30-second expiry and the on-conflict overwrite that applies only to an expired row).
- `ResendGrant`: `reserve_transaction` in `apps/sync/lib/chalk_sync/stateholder/postgres/publication_grants.ex` returns the existing row for a known operation id, whatever its status, except an open row that has expired (the lookup in `apps/sync/lib/chalk_sync/stateholder/postgres/sql/publication_grants.ex` skips it, so the insert replaces it).
- `CompleteGrant`: `complete_transaction` in `apps/sync/lib/chalk_sync/stateholder/postgres/publication_grants.ex`, and the completion update in `apps/sync/lib/chalk_sync/stateholder/postgres/sql/publication_grants.ex` that extends the reservation to at least 5 minutes.
- `RoleDemote`: `apps/sync/lib/chalk_sync/stateholder/postgres/role_transition_planner.ex` (`lock_publication_reservations`, the exercised-source check) and `apps/sync/lib/chalk_sync/stateholder/postgres/sql/role_transition_planner.ex`.
- `Claim`: `apps/sync/lib/chalk_sync/stateholder/postgres/sql/external_operation_claims.ex` (`claim_operations_where`: the 60-second lease, the attempt count capped at 100, and the three reservation blocks for a source stop, `remove_participant` and end operations).
- `NodeCalls`, `NodeHears`, `NodePending`: `apps/sync/lib/chalk_sync/external_operation_consumer.ex` (`dispatch_with_context`, `execute_operation`, `@max_attempts`).
- `NodeRetriesSoon`: a call that is known to have failed ends its claim lease early. `apps/sync/lib/chalk_sync/external_operation_consumer/dispatch.ex` (`@known_failures`), `apps/sync/lib/chalk_sync/external_operation_consumer/execution.ex` (the `:retry_soon` clause of `settle`, `schedule_retry`) and `apps/sync/lib/chalk_sync/stateholder/postgres/sql/external_operation_claims.ex` (`retry_operation_soon`, which changes the row only while `attempt_count` is the one this node claimed). The rule `RetryKeepsOthersLease` checks that it never ends another node's lease.
- `ProviderRevokes`, `ProviderCloses`: a removal at the provider. `apps/api/internal/providerbridge/sfu_remove.go` (`stopParticipant`: `revokeSources`, then `closeRemovedParticipant`) answers confirmed only after both, and `features/media/sfu/internal/media/node_remove.go` (`RemoveParticipant`) closes the session and raises the fence in one step.
- `SessionOpens`, `SessionDrops`: a create or a disconnect at the SFU, at any time. `staleCreate` in `features/media/sfu/internal/media/node_create.go` refuses a create below the fence. `RemovedNeverListens` checks that a removed person is left with no session.
- `NodeFinalizes`: `apps/sync/lib/chalk_sync/stateholder/postgres/external_operation_finalizer.ex` (`finalize_transaction`) and `apps/sync/lib/chalk_sync/stateholder/postgres/role_transition_settlement.ex` (`settle_child`, the parent status).

Each Postgres action is one transaction under the Episode control row lock. `Claim` and `NodeRetriesSoon` lock only the operation row.

## Run options and evidence

The two-node role-transition run has 785,000 states, so run the check on the Mac mini or Instabox, not the Air. It checks one operation kind at a time on two nodes, then every rule on one node, then the claim rules without the SFU's revision ordering, because only the claim checks protect a provider that applies controls in arrival order.

`MaxAttempts = 2` stands for the 100 attempts of the code. `run.sh --deep` uses 3 attempts and 5 control revisions.

## Read a failure

Read every TLC result with `tools/formal/external-operations/ExternalOperations.chart.cfg` (set its `Break` to the variant you want to read) and `tools/formal/external-operations/ExternalOperations.view.mjs` so that states and steps use the words of a person in the call. Use the chart config as it is: its view is not a bisimulation of the model, so do not add a `VIEW` to the cfg.

**A rule breaks on the real code.** Tell the path the view gives, then replay it against the real code before you call it a bug: each step is one transaction, so a replay is a Postgres-backed test like the ones in `apps/sync/test/chalk_sync/external_operations_findings_test.exs`.

The two claim variants run with `Ordered = FALSE`, because the Chalk SFU refuses a stale control by revision and hides them.

The cases that every model shares are in [the formal models README](../README.md).

## What the model leaves out

- One participant, one source (the microphone), one Episode. Camera and screen share, several participants and publication fences from other sources are not modeled.
- An SFU node that predates the remove-participant route. The API then confirms a removal on the revoke alone, so `RemovedNeverListens` does not hold on such a node until it is updated.
- One operation kind per run (`rt`, `rem` or `end`). The three together are more than TLC can enumerate. Interactions between a remove and an end in the same Episode are not checked.
- `role_transition_subscription_stop`, which closes what a seat receives when its role loses `subscribe`, is not modeled. It is claimed, retried and settled like a source stop, but no grant competes with it: the signalling route reads the role on every pull, and the API reads it again before it closes anything.
- The role-transition parent and its cleanup are one status. Settlement of the parent from several children is not modeled.
- The 100 attempts are 2 (3 with `--deep`), and control revisions stop at 4 (5), with at most 2 role changes. A bug that needs more than that is not found.
- The waits after a known failure (at most 3 seconds for half a minute, then doubling to 60) are not modeled: once `NodeRetriesSoon` ends the lease, the next claim may come at once.
- Time is a set of flags that expire when the model says so: the 30-second request, the 5-minute fence and the 60-second claim lease. Clock skew and exact durations are not modeled.
- Provider answers: the SFU grants, refuses (when `GrantRefusals` is on) or does not answer. Other error classes collapse into those.
- Liveness (`OperationsSettle`) runs on one node with no crashes, because a node that stops forever settles nothing. Crashes are covered by the safety runs on two nodes.
- The finalizer's other effects (webhooks, attendance, the roster) are not modeled, only the status of the operation.
- The regression tests cover the three fixed bugs only. The other rules are checked against the model of the code, and the `anchors` tie the model to it.
