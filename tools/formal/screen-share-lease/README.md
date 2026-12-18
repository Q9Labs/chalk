# Screen-share lease model

A TLA+ model of the screen-share lease of one Chalk Episode: the `sync_screen_share_leases` row and the `Live.Episode` process that acquires, renews and releases it while it follows the media plane's observations. TLC checks five rules over every order of those steps, and checks that each of seven broken variants of the code breaks its rule.

Run `./run.sh` (about a minute, Java 11 or later). CI runs it when a covered file changes.

`anchors` lists the code fragments each action mirrors; `run.sh` fails when one is gone. `breaks` lists the broken variants and the rule each must break. `findings` lists a rule the real code breaks today (none now); `run.sh` reports it and stays green, and fails once the rule holds.

## Findings

No rule is broken today. `findings` is empty, and `tools/formal/screen-share-lease/run.sh` still checks every rule listed in it. Both rules below were findings and the code now holds them:

- `AtMostOneShare`: the coordinator looks at the plane every 15 seconds. A look at an unchanged cursor now renews the lease (`apply_equal_media_observation` reconciles the leases), the renewal window is 20 seconds so it outlasts the 15-second look interval, and a lease whose hard cap ends before the next look is replaced while the share runs (`renew_screen_lease`, `ScreenShareLease.outlasts_renewal?`). The variants `equal_look_skips_renew`, `short_renewal` and `hard_cap_lapses` restore each old behavior.
- `ReshareGetsFullLease`: `Live.Episode` ignores a failed release (`_ = release_screen_lease(...)`) and forgets the lease, so the row stays. A share that starts without a lease in memory now replaces the owner's old row (`:replace_own` in `acquire`), with a new lease id and a full hard cap. The variant `reshare_inherits` restores the old behavior.

## What each action covers

- `Acquire`, `Renew`, `Release`: `apps/sync/lib/chalk_sync/stateholder/postgres/screen_share_lease.ex` (`acquire` with `acquire_query`, `own_live_lease` and `keeps_lease`, `renew`, `outlasts_renewal?`, `release`). The row is an upsert on (tenant, episode). The same active owner keeps the lease id and the hard cap, unless the caller starts a new share (`:replace_own`).
- `Time`: `@default_renewal_ms` (20 s) and `@default_hard_lifetime_ms` (30 s) in `apps/sync/lib/chalk_sync/stateholder/postgres/screen_share_lease.ex`, and `@live_reconcile_interval_ms` (15 s) in `apps/sync/lib/chalk_sync/episodes/coordinator.ex`.
- `EnableScreen`: `apps/sync/lib/chalk_sync/live/episode.ex` (`enable_reserved_publication` for `:screen`, `acquire_screen_lease`, `retain_or_release_screen_lease`).
- `StopCommand`: `apps/sync/lib/chalk_sync/live/episode.ex` (`maybe_release_screen_lease`).
- `Observe`, `Look`, `Conflict`: `apps/sync/lib/chalk_sync/live/episode.ex` (`apply_media_observation`, `compare_media_cursor`, `apply_equal_media_observation`, `apply_newer_media_observation`, `reconcile_screen_leases`).
- `Handle`, `Observed`, `Rel`: `apps/sync/lib/chalk_sync/live/episode/` (`reconcile_observed_screen_lease`, `renew_screen_lease`, `rotate_screen_lease`, `acquire_observed_screen_lease`, `release_and_forget_screen_lease`, `release_screen_lease`).
- `Join`, `Leave`, `ClientStops`: the participant authority generation that `reconcile_observed_screen_lease` reads, and the media plane dropping a publication. Their code is outside this model.

Each Live.Episode step is one `GenServer` call. The lease row changes in its own Postgres transaction, so a failed pass leaves the row changed and the memory unchanged, and the model keeps that split. If a change makes a pass atomic or moves a lease write after the memory update, the model's step is wrong and must change too.

## Read a failure

Read every TLC result through `tools/formal/screen-share-lease/ScreenShareLease.view.mjs` as the view, with small bounds (`Horizon = 2`, `Renew = 2`, `Hard = 3`, `Every = 3`, `MaxSeq = 2`, `MaxLid = 2`) so that the chart stays small. It turns a violation into the shortest path in plain words.

**A rule breaks on `Break = "none"`.** Tell the path the view gives, then replay it against the real code before you call it a bug. A replay is a throwaway Postgres-backed test that drives `Live.Episode` with the media-plane test adapter, moves the clock by changing the lease row's timestamps, and forces the release to fail by holding a row lock (run it on Instabox). If the replay shows the bug, report it with the path in Chalk's words and add the rule to `findings` until it is fixed. If the replay does not show it, the model is wrong: find the step whose guard differs from the code and fix the step.

The cases that every model shares are in [the formal models README](../README.md).

## What the model leaves out

- Two people with one generation each. A rejoin with a new generation is covered only by the authority check in `Handle`.
- Time in 5-second units, and the hard cap as 25 seconds instead of 30, to keep the state space small. Time passes only after `Live.Episode` applied the plane's newest observation, so a delivery that takes more than 5 seconds is not modeled.
- A new observation always is the plane's newest. A late delivery of a snapshot newer than the last applied one but older than the plane's newest is not modeled. A repeat or an older cursor is.
- The media plane as a set of publications with a cursor. Provider calls, track pausing (the model runs `StopCommand` only after the plane dropped the share), the grant failing for reasons other than a terminal error, and incarnation changes of the cursor are not modeled.
- A leave drops the authority at once and the plane drops the publication later. The finalizer's `stop_participant_screen_share`, which deletes the lease, is not modeled.
- Several Episodes, several `Live.Episode` processes for one Episode and a node crash.
- The `acquiring` state that the table constraint allows is never written, so it is not modeled.
- Bounds: 131,021 distinct states on every run.
