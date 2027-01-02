# Client connection and recovery model

A TLA+ model of the SDK's connection lifecycle (`sdks/typescript/client/src/connection/lifecycle.ts`): join, a Sync or media link that drops, the recovery cycle, the access refresh, terminal frames and Leave. Every lifecycle step is one item on the actor queue, so the model keeps that queue and takes its head, with the recovery fiber and the refresh fiber beside it.

`./run.sh` checks the anchors, then every row of `runs`: the rules on the real code, and each broken variant of the code, including the three bugs the model found. It takes about two minutes.

## Findings, fixed

The model found three bugs. The code fixes them, and `runs` keeps each old behavior as a `break-*` variant that must still break its rule, so the check shows the rule can fail. Each one has a replay against the real lifecycle in `sdks/typescript/client/src/connection/recovery-model-replay.test.ts`.

**F1, a media blip downgraded a Sync recovery** (`break-sync_downgrade`, `RqRule`). `recover(kind)` used to overwrite `recoveryQueued` with the newest kind, so a media blip after a lost Sync turned the plan into a media plan, which never fails the Connection, and the person stayed on "reconnecting" for ever. Now a queued recovery only changes kind to `sync`, so both orders fail with `sync_recovery_exhausted` once media is gone too.

**F2, a recovery attempt kept going during Leave** (`break-leave_keeps_going`, `LeaveRule`). The waiting attempt used to refresh access and restart media while the Connection was leaving. Now `leave` calls `stopRecovery`, which interrupts the recovery fiber and clears `recoveryQueued`.

**F3, live on a grant that ran out** (`break-grant_stays_live`, `GrantRule`). The refresh used to retry for ever while the Connection stayed `live`. Now the retry is timed to land when the grant runs out (`access.millisecondsUntilExpiry`), and a failed refresh after that point fails the Connection with the recoverable `access_unavailable`, so the app shows a rejoin prompt. Live media is the one exception (below).

## An outage while media works

The SFU keeps a call's media going while Sync, the API or the tunnel is away, so the client does too. `Carried` is the rule (`mediaCarriesCall`): losing Sync or access alone never ends a call whose media is live, or whose media dropped less than one recovery window ago. `HeldCallSurvives` checks it, and `break-sync_loss_ends_held` and `break-expiry_ends_held` are the code from before. The hold has an end: once media is gone for longer, the next failed refresh (`ExpiredGrantNotLive`) or the next failed Sync recovery (`RecoveryEnds`, `break-held_forever`) fails the Connection. Final Sync frames, refused access and Leave end a held call as they end any other.

## What each action covers

All paths are under `sdks/typescript/client/src/`.

- `Active`: `sdks/typescript/client/src/connection/lifecycle.ts` (`active`).
- `UserJoin`, `ProcessJoin`, `JoinSucceeds`, `JoinFails`: `performJoin`. The model keeps only the new epoch, the new clients and the media recovery that `join` starts when media is not live.
- `UserLeave`, `ProcessLeave`, `LeaveEnds`: `performLeave` and `leaveIsConfirmed`. The model ends Leave in `left` and does not distinguish a confirmed from an unconfirmed Leave.
- `CanRejoin`, `Ends`, `ProcessRejoin`: `rejoinLostSeat`, its two callers (`commitSnapshotFailure`, `settleTerminalSnapshot`), `offerJoin` and `sdks/typescript/client/src/connection/seat-rejoin.ts`. `SeatEnds` and `SeatAfter` are the server: what `seat_lapsed` would answer.
- `StopPorts`: `stopPorts`, which clears `recoveryQueued`, closes the scope (this ends the recovery and refresh fibers), stops the clients and clears the grant.
- `ProcessSnapS`: `handleSyncSnapshot`, `settleTerminalSnapshot`, `finishTerminalSnapshot`, `syncTerminalFailure`, `syncNeedsRecovery`.
- `ProcessSnapM`: `handleMediaSnapshot`, `mediaNeedsRecovery`.
- `RecoverPost`: `recover`. This is where the F1 fix lives (`RqRule`).
- `FiberGrace`, `ProcessRec`, `PlanCycle`, `AfterExh`, `BackoffWakes`: the body of the fiber that `recover` forks, with `recoveryPlan` and `waitForTransportChange`.
- `AttemptSeesSync`, `AttemptSeesMedia`, `AttemptRestartMedia`, `AttemptRestartSync`, `AttemptSucceeds`, `AttemptFatal`, `AttemptExhausted`: `attemptRecovery`, `recoveryOperation`, `recoverSync`, `recoverMedia`, `restartSync`, `syncNeedsReplacement`. Both `recoverSync` and `recoverMedia` run in every try, whatever the plan kind.
- `ProcessFin`: `finishRecovery`. `ProcessFail`: the `failForSnapshot` branch of the loop. `ProcessExh`: `recoveryExhausted`, with `Carried` for `mediaCarriesCall`. `ProcessRest`: the enqueue inside `restartSync`.
- `GrantAges`, `RefreshStarts`, `RefreshReturns`, `ProcessRefr`: `scheduleRefresh`, `refreshAccess` and `sdks/typescript/client/src/access/manager.ts` (`millisecondsUntilRefresh`, the expiry check on a grant).
- `MediaRunsLate`: `mediaLostAt` and `MEDIA_RECOVERY_TIMEOUT_MS`.
- `SyncDials` to `MediaFails`: the Sync client phases in `sdks/typescript/client/src/sync/v1-client.ts` (`idle`, `connecting`, `recovering`, `live`, `terminal`, `stopped`; the model calls the authenticating step `recovering`) and the media phases (`idle`, `connecting`, `live`, `recovering`, `failed`).

## Run options and evidence

`tools/formal/client-recovery/run.sh break-leave_keeps_going` runs one row. The full TLC logs go to the folder that the last line prints. Each row is one TLC run with its own bounds, because the fault budgets multiply, so each row stays small.

The replay tests run with the package's tests:

```sh
cd sdks/typescript/client && pnpm exec vitest run src/connection/recovery-model-replay.test.ts src/connection/held-call.test.ts
```

## Read a failure

Read every TLC result through `tools/formal/client-recovery/ClientRecovery.view.mjs` as the view so that states and steps use the words of a person in the call. The chart budget is 500 states, so write a small config for the chart. These bounds (`MaxSyncFaults MaxMediaFaults MaxTerminal MaxRefreshFaults MaxLeaves SyncMayDie`) give one chart each:

| Chart                                         | Bounds        | What it draws                                                      |
| --------------------------------------------- | ------------- | ------------------------------------------------------------------ |
| a link drops and recovers                     | `1 0 0 0 0 F` | The whole recovery loop, all rules hold.                           |
| the call ends or you are removed              | `0 0 1 0 0 F` | Final frames, `EndingIsFinal`, `RemovalReported`.                  |
| F2, recovery restarts during Leave            | `0 0 1 0 1 F` | The old bug path (a `break-*` variant) to `NoRestartWhileLeaving`. |
| F3, live on a grant that ran out              | `0 1 0 2 0 F` | The old bug path (a `break-*` variant) to `ExpiredGrantNotLive`.   |
| F1, the network gone for good, `RecoveryEnds` | `1 1 0 0 0 T` | The old counterexample for `SPECIFICATION LiveSpec`.               |

Use the `ClientRecovery.cfg` constants with those bounds, add `NoRestartWhileLeaving` and `ExpiredGrantNotLive` to its `INVARIANTS` for the F2 and F3 charts, and use `LiveSpec` with `PROPERTY RecoveryEnds` for F1.

**A real-code row fails.** Tell the path the view gives, then replay it against the real lifecycle before you call it a bug: add a case to `sdks/typescript/client/src/connection/recovery-model-replay.test.ts` (or `sdks/typescript/client/src/connection/held-call.test.ts` for an outage) that drives the same events through the fake Sync and media clients in `sdks/typescript/client/src/space-client/core.test.helpers.ts`, with the manual clock. If the replay shows the bug, report it with the path in Chalk's words and leave the rule as it is. If the replay does not show it, the model is wrong: find the step whose guard differs from the code and fix the model.

The cases that every model shares are in [the formal models README](../README.md).

## What the model leaves out

- Time. Backoff, the 250 ms quiet period, the 60 second budget and the Leave timeout are all "any time later". A recovery try may run out only after it has restarted a failed media or a terminal Sync that may recover, and not while both links are live.
- One join by the person. `MaxEpoch = 1` in every row, so their own rejoin after Leave, after a failure or after the call ends is not checked. `epoch` still guards stale queue items.
- The automatic rejoin's spacing is time, so a run rejoins at most once. The seat read is one atomic step of the actor, and a rejoin that fails ends like any failed join, not on the timed-out screen. The teardown before the rejoin is one step too, so a Leave that gets into the queue ahead of the rejoin is not modeled; `sdks/typescript/client/src/connection/seat-rejoin.test.ts` covers it.
- What happens inside the Sync client and the media client. The model sees their phase only. Sync's own reconnect, receipts, and the SFU are left out. A Sync that dies for good, and media after it, is a switch (`SyncMayDie`). Media that dies for good alone is left out, because a media-only recovery never ends a call.
- The access grant is a four-step age (`fresh`, `stale`, `expired`, `revoked`). The contents of tokens, media connection replacement (`replaceMediaConnection`, the 409 superseded path, `refreshAfterRejection`) and automatic media replacement are not modeled. A grant can expire only after a refresh failed, because the refresh fiber wakes before the window closes.
- The join path. `JoinFails` happens at any time, and `access_retry`, `cancelPendingAdmission`, the Episode status check and the initial media start are not modeled.
- A Leave with an unconfirmed acknowledgement ends in `left` in the model. `closed` (dispose) is not modeled.
- One recovery fiber and one refresh fiber at a time. Snapshot items on the queue are coalesced to one of each kind, because the handler reads the latest state.
- The foreground deadline and tab visibility rules in `recoverMedia` and `recoverSync`.
- `sdks/typescript/client/src/space-client/reload-rejoin.ts` (the reload marker) and `sdks/typescript/client/src/space-client/offline-actions.ts` (actions queued while offline) sit above this lifecycle and are not covered.
- The media controller (`sdks/typescript/client/src/space-client/media-controller.ts`) is covered by `media-control-formal`.
- Bounds are one fault of each kind per row (see `runs`).
