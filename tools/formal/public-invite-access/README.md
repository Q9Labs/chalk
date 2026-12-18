# Public invite access model

A TLA+ model of one guest who arrives through a Space's public invite, in the Go API: the invite and its generation, the arrival, the Sync admission request and the host's decision, the grants the API issues, and the auto Space lifecycle worker that ends the call and archives the Space. TLC checks both admission modes, `knock` and `open`. It checks that a guest is admitted only while the invite, Space, Episode and arrival they knocked on are still valid, that a request has one decision, that a terminal arrival never changes, that no knock or join works in an archived Space, and that a refresh token goes only to a live participant. It also checks that a lifecycle-archived Space has no active Episode and that a waiting guest is not turned away when the host opens the Space. `findings` lists rules that break on the real code and is empty now.

Run `./run.sh` (a minute or two, Java 11 or later). CI runs it when a covered file changes.

`anchors` lists the code fragments each action mirrors; `run.sh` fails when one is gone. `breaks` lists the broken variants and the rule each must break. The Go replay of the archive rule is `TestArchiveLeavesNoActiveEpisode` in `apps/api/internal/adapters/postgres`.

## Fixes the rules depend on

All eight hold on the real code at the bounds below. Two fixes keep them true:

- **Archive then end again.** A guest can start an Episode between the worker's first `EndEpisode` and `ArchiveSpace`. An archived Space takes no new guest, so `LifecycleWorker.process` calls `EndEpisode` once more after the archive (request key `end-after-archive`) and only then marks the lifecycle archived. The Postgres replay `TestArchiveLeavesNoActiveEpisode` covers it. The model step is `LifecycleEndAfterArchive`; the variant `archive_without_second_end` drops it.
- **Open admits the waiting.** When the host changes a knock Space to open, `pendingGuestArrivalValid` accepts open mode and `ArrivalStatus` calls `admitPendingArrival`, the same grant and admit that `Arrive` does for an open Space. The model steps are `HostOpensSpace` and `OpenedAdmit`; the variant `open_turns_away` brings the old turn-away back. The host's pending request is not decided any more, because its provenance needs mode knock.

`tools/formal/public-invite-access/findings` lists rules that break on the real code and is empty now. `tools/formal/public-invite-access/run.sh` checks every listed rule still breaks, so a new finding goes there until it is fixed.

## What the code promises, and what it does not

- Collecting a knock grant (`UpdateArrivalState` with `RequirePending`) takes the invite, Space, Episode, arrival and participant locks and checks `publicAdmissionProvenanceValid`, so the checks and the write are one transaction. `DecideAdmissionRequest` does the same for the host decision, and keeps the operation name of a reserved decision (`admit_participant` or `deny_admission`).
- Open mode has no admission request. `GrantPublicAccess` calls `JoinPublic`, which never reads the arrival, and then `UpdateArrivalState` without `RequirePending`. Only `arrivalTransitionAllowed` guards that write, so a guest who left meanwhile keeps a live Sync participant for a moment but the arrival stays `left`. The same holds when the open or account path fails the transition: the participant stays and nothing discards the grant. This is a ghost participant, which the code does not promise to avoid, and it is not a rule here. Sync has no disconnect reaping, so ghosts are normal after a guest walks away.
- An `ending` Episode counts as live for a join (`GetLiveEpisodeForPublicJoin` and `LockLiveEpisodeForUpdate` use `status in ('active', 'ending')`), so a guest cannot start a second call while the first ends, and the join then fails with `ErrEpisodeNotActive`.
- An admitted guest in an archived Space can still refresh (`RefreshAccess` does not check the Space). Only the new knock and the new join check the archive. This is why `NoGrantToInactiveParticipant` is about the participant and the Episode and not the Space.

## What each action covers

- `Rotate`, `SetInviteEnabled`: `Runtime.RotateInvite` and `Runtime.UpdateInvite` in `apps/api/internal/publicinvites/service.go`. Arrival creation checks the current generation of an enabled invite.
- `Arrive`: `Runtime.Arrive` and `Service.CreateArrival` (`apps/api/internal/publicinvites/service.go`).
- `Knock`: `PublicInviteRepository.CreateAdmissionRequest` (`apps/api/internal/adapters/postgres/public_episode_admission.go`): invite, Space and arrival locks, the archived Space refusal, `ensurePublicLiveEpisode`, the provenance check, then the joining participant.
- `Decide`: `PublicInviteRepository.DecideAdmissionRequest` (`apps/api/internal/adapters/postgres/public_episode_admission.go`): the lock order, the operation-name fence (`GetAdmissionDecisionOperationName`), the provenance check, `createOrRetryAdmissionDecision` and `ReserveEpisodeAdmissionDecision`.
- `SyncApply`, `SyncEndsEpisode`, `SyncLeaves`, `RequestExpires`: Sync applies the reserved decision, ends the Episode, finishes a leave and expires a request. They are inputs to this model and are covered by the `sync-entry-leave-formal` and Sync tests, not here.
- `CollectEnds`, `CollectGrant`, `CollectCommit`: `Runtime.resolvePendingAdmission` and `Runtime.finishPendingArrival` (`apps/api/internal/publicinvites/service.go`), `accessPort.GrantPublicAccess` (`apps/api/internal/publicinviteapp/access.go`) and `UpdateArrivalState` (`apps/api/internal/adapters/postgres/public_invites.go`) with `publicAdmissionProvenanceValid` and `arrivalTransitionAllowed`.
- `OpenRead`, `OpenGrant`, `OpenCommit`: `Runtime.Arrive`, `EpisodeLifecycleRepository.JoinPublic` (`apps/api/internal/adapters/postgres/episode_public_join.go`) and `UpdateArrivalState` without `RequirePending`.
- `LeavePending`, `LeaveRevoke`, `LeaveFinish`: `Runtime.Leave`, `accessPort.RevokePublicAccess` and `EpisodeLifecycleRepository.LeavePublic`.
- `RefreshRead`, `RefreshIssue`, `RefreshFails`: `Runtime.RefreshAccess` and `accessPort.RefreshPublicAccess`, with the `GetSyncTokenSubject` query in `apps/api/db/queries/sync_lifecycle.sql`.
- `HostOpensSpace`, `OpenedAdmit`, `OpenedTurnsAway`: `Runtime.ArrivalStatus`, `Runtime.admitPendingArrival` and `Runtime.pendingGuestArrivalValid` (`apps/api/internal/publicinvites/service.go`). `OpenedTurnsAway` exists only in the variant `open_turns_away`.
- `LifecycleEnd`, `LifecycleEndAfterArchive`, `LifecycleArchive`: `LifecycleWorker.process` (`apps/api/internal/publicinvites/lifecycle_worker.go`) and `lifecycleActions.EndEpisode` and `ArchiveSpace` (`apps/api/internal/publicinviteapp/lifecycle_actions.go`).
- `HostEndsEpisode`, `ArrivalExpires`: the host ending a call, and the arrival's `expires_at` passing.

Each repository action is one Postgres transaction. The guest's own calls (a collection, a refresh, a Leave) are modeled as separate steps with a read and a later write, because the code reads in one transaction and writes in another. If a change merges or splits transactions, the model's steps are wrong and must change too.

## Run options and evidence

`run.sh --tlc` skips the anchors. Set `FORMAL_OUT` to keep the TLC logs in a folder you choose; the last line prints the folder.

Real code breaks, shown once: each variant in `breaks` mirrors a one-line edit of the Go. Applied to the real code, a Postgres test fails for six of the seven: `TestDashboardCallPublicKnockReachesEpisodeAdmission` for `collect_skips_provenance`, `decide_skips_provenance` and `decide_not_fenced`, `TestPublicArrivalTerminalStateStays` for `transition_unchecked`, and `TestPublicInviteArchivedSpaceTakesNoGuests` for `join_ignores_archive` and `knock_ignores_archive`. No test shows `issue_skips_participant`, because the database cancels a participant's join seat when the participant leaves or the Episode ends, which hides the extra conditions in the token SQL. The model keeps that variant because the SQL conditions are the guard that the code relies on for an active participant.

## Read a failure

Read every TLC result through `tools/formal/public-invite-access/PublicInviteAccess.view.mjs` as the view so that states and steps use the words of a guest and a host. The model is over the chart budget of 500 states, so draw a chart only for a rule that breaks. To see the finding, copy the cfg, set `MaxGen = 1` and add `ArchiveLeavesNoActiveEpisode` to its `INVARIANTS`.

**A rule breaks on `Break = "none"`.** Tell the path the view gives, then replay it against the real code before you call it a bug. Each step maps to one transaction or call, so a replay is a Postgres-backed Go test that drives those calls in that order, like the one for the finding. If the replay shows the bug, report it with the path in Chalk's words and leave the rule as it is. If the replay does not show it, the model is wrong: find the step whose guard differs from the code and fix the step.

The cases that every model shares are in [the formal models README](../README.md).

## What the model leaves out

- One guest, one invite, one Space. Several guests, the Episode capacity limit and the per-tenant live Episode limit are not modeled.
- Admission modes are fixed for a run. Changing a Space's admission policy while guests wait is not modeled, and the legacy knock decision path (`decideLegacyAdmissionRequest`) is left out.
- Sync is a few steps (apply a decision, end an Episode, finish a leave, expire a request). Its own ordering is covered by `tools/formal/sync-entry-leave`, and its seats, entries and generations are not modeled here.
- Time is a few events: the arrival and the request expire, the lifecycle worker runs. The worker's claim lease, its retries and its deadline are left out. The guest's identity (guest credential, account, media proof) and the provider binding are not modeled.
- Each model action is one transaction, as the code orders them. A crash between two of a guest's own calls is covered only where the model keeps them as two steps (a collection's read and commit, a Leave's revoke and finish, a refresh's read and issue).
- A ghost participant is not a rule. After a failed or late write the participant can stay in Sync until the Episode ends. The code does not promise otherwise.
- Bounds: 2 invite generations, in each mode. More generations add no new order of the rules here, because a rotate only needs to differ from the arrival's generation.
