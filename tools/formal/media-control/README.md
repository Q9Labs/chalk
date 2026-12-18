# Media on/off control model

A TLA+ model of how a device, Sync and an SFU keep one participant's microphone, camera and screen share on or off over unreliable networks. It checks the decided media control rule:

- Turning media off is the device's decision and never fails. The device stops capture at once, tells Sync, and resends until Sync shows it off. Sync accepts every off.
- Turning media on is Sync's decision. The UI shows pending until Sync shows the source live.
- After a reconnect, the device resends its offs and takes every on from Sync.

## Result

Under the decided rule all four properties hold at the checked bounds, for the Chalk SFU, for an idealized Chalk SFU and for the Chalk SFU as a separate service. The `current` variant (the SDK before `offDebt`) violates P2 and P4. `./run.sh` reproduces them.

| Property | Meaning                                                                                                            | `decided` | `current`    |
| -------- | ------------------------------------------------------------------------------------------------------------------ | --------- | ------------ |
| P1       | A muted source never captures and nothing flows to the SFU, in any state, including during and after a reconnect   | holds     | holds        |
| P2       | An off is never lost across a reconnect: when the Sync link returns, every off Sync has not accepted is still owed | holds     | **violated** |
| P3       | The UI never shows on before Sync does                                                                             | holds     | holds        |
| P4       | After faults stop and delivery is fair, device and Sync agree again                                                | holds     | **violated** |

P1 and P3 hold for `current` because the SDK stops capture locally and shows on only from a Sync snapshot. The failure is purely an off that Sync never receives.

`runs.txt` lists every run with its bounds and expected outcome (`pass` or `violated`). `./run.sh` runs them and fails if any outcome differs.

## What the model covers

| Model                                  | Real system                                                                                                                           |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `want`, `seq`                          | `SourceWorker.desired` (`enabled`, `revision`)                                                                                        |
| `cap`                                  | local track enabled state (`#pauseTracks`, `localEnabled`)                                                                            |
| `offState`: `queued`, `sent`, `failed` | `SourceWorker.result`: work not yet run, command in flight, `status: "failed"` with `cleanup: true`                                   |
| `reconciled`                           | `#syncLive` and `#reconcileIntents`                                                                                                   |
| `view*`, `Ui`                          | the Sync snapshot's media items and `MediaSlice` pending state                                                                        |
| `grant`, `lastSeq`, `hostMute`         | Sync's live Episode: `apply_live_target`, `set_media_pause`, `reserve_publication_grant` (`apps/sync/lib/chalk_sync/live/episode.ex`) |
| `pubs`, `sess`, `sfuUp`                | the publication ledger behind the Go API (`apps/api/internal/adapters/chalksfu/adapter.go`) and the device's SFU session              |
| `intent`, `reconnected`                | ghosts that exist only to state the properties                                                                                        |

Faults: message loss, duplication and reordering on device to Sync and device to SFU, Sync-link drops, SFU-session drops with a rebuild (new session id), host mute and lift, failed remote SFU closes. Sources: any set of `Sources` (microphone, camera and screen share are interchangeable in the model; they share links and fault budgets).

The deployed Chalk SFU (`distributed`) runs apart from the API. A remote revoke or close call can fail or be lost, and a dead session's publications can linger. The SFU's source fence is atomic inside its own routing state; executable SFU tests check leases and revision ordering. The `atomic` comparison assumes Sync and the SFU share an authority: closes cannot fail, dead sessions leave no publications, and revocation removes a publication in the same step. That comparison does not prove the deployed service.

## What it proves and what it does not

- **Bounded.** TLC checked every behavior within the bounds in `runs.txt`: revisions per source (`MaxSeq`), link drops (`MaxDrops`), lost messages (`MaxLoss`), host mutes, failed closes. A bug that needs more events than the bounds allow is not found. The bounds are small on purpose; the counterexamples need only five to eight steps.
- **Channels keep the latest message of each kind per source.** A message can arrive again or after a newer one (duplication and reordering) and can be lost. A scenario where two messages of one kind are both in flight and both arrive in order, with the older one overtaking nothing, is folded into the sequential case. Receivers ignore anything not newer, so this loses no behavior the receivers could tell apart, but it is an abstraction.
- **Liveness assumes fairness.** After the fault budgets run out, repairs happen: resends, deliveries, snapshots, reconnects, SFU admits, closes and garbage collection are weakly fair. Loss, drops, host mutes and user actions get no fairness. This is the standard fair-lossy channel assumption; it says nothing about an outage that never ends.
- **Several sources** run only at the smaller `deep-*` bounds. Sources are symmetric in the model, and safety runs use TLC symmetry; liveness runs do not.
- **Sync ordering is assumed.** The model gives each device command a revision and has Sync ignore any command older than one it already accepted. The SDK sends command ids and compares control revisions; I did not verify that the Sync server orders a device's commands the same way.
- **An off with no publication.** In `apply_live_target`, an off for a source with no observed publication is confirmed without storing a pause. The model always stores the off. This path is not covered.
- **One participant, one device.** Other-device microphone handoff, screen leases, subscribers, recording, receive-side behavior and the media itself are out of scope. Timeouts are nondeterministic steps, not clocks.
- **Not connected to the code.** The model describes `origin/master` at `3f9fe4385` and is not tied to it by an executable test, so it cannot detect drift. A passing model does not prove the SDK. Its executable anchors and findings tests are the bridge to the SDK.
- **Not in CI.** `./run.sh` runs by hand. The default set takes a few minutes; `DEEP=1` adds about 20 minutes.

## Run it

```sh
./run.sh                 # default runs, a few minutes
DEEP=1 ./run.sh          # plus the multi-source runs
./run.sh legacy-P2-1src   # one run
node trace-diff.mjs results/cf-current-P2-1src.txt   # a counterexample, one line per step
```

It needs Java 11 or newer and `curl`. The first run downloads TLC (`tla2tools.jar`) into `~/.cache/chalk-tla/` and checks its SHA-256. Every model under `tools/formal` reads one pin, stable v1.7.4 with its checksum, from `tools/formal/tla2tools.sh`, so a re-published release fails the checksum for all of them at once. The committed results were produced with a v1.8.0 pre-release (TLC 2026.10.30, rev 090e85c). v1.7.4 (TLC 2.19) reproduces the outcome of every run. MediaControl pass runs give the same state counts, but MediaHeal runs find more distinct states (1,867,947 against 1,617,232 for `heal-decided-safety`), with or without the written-out fairness, so the count depends on the TLC version. Each run writes its exact configuration to `results/<run>.cfg`, the TLC output to `results/<run>.txt` and a row to the run summary (regenerated by each full run). The script exits non-zero if any run does not match its expectation in `runs.txt` (`pass` or `violated`).

Files:

- `MediaControl.tla`: device, Sync and network, the four properties, the reachability witnesses.
- `Sfu.tla`: the SFU, behind six operators.
- `runs.txt`: one row per run, with bounds, variant, SFU kind and expected outcome.
- `run.sh`, `trace-diff.mjs`: the runner and the trace condenser.
- `results/`: where `run.sh` writes each run's config, its TLC output and the summaries. Only the three counterexamples this README cites are committed; `./run.sh` regenerates the rest.

## Swap the SFU

`MediaControl.tla` talks to the SFU only through `Sfu.tla` (`Pub`, `Admit`, `OnRevoke`, `OnSessionLost`, `Collectable`, `Closable`) and the actions `SfuAdmit`, `SyncCloseOk`, `SyncCloseFail`, `SfuGc`, `DropSfu` and `RebuildSfu`, which schedule those operators.

- The `authority` column in `runs.txt` picks the deployed `distributed` model or the `atomic` comparison. `run.sh` maps it to `CloseCanFail`, `OrphansLinger` and `AtomicRevoke`.
- To model a different SFU, change the operators in `Sfu.tla`, or add constants to it. For example, an SFU that admits a publication without asking Sync for a grant is a change to the guard in `SfuAdmit`, and an SFU with its own session recovery is a change to `OnSessionLost` and `RebuildSfu`. Then rerun `./run.sh`; the properties do not mention the SFU.

## Variants and properties

`ReconnectRule` selects the device's reconnect behavior:

- `decided`: offs are resent until Sync acknowledges them, after every timeout and every reconnect.
- `current`: an off is sent once, when the user turns it off. A timeout marks it failed, and a failed off is never sent again. An off queued while offline is sent on reconnect.
- `adoptSync` (deliberately broken): the device turns a source back on when Sync still shows it on. P1 fails on it.

`OptimisticUi = TRUE` is the second deliberately broken variant: the UI shows on as soon as the user asks. P3 fails on it.

Reachability witnesses (`W1`, `W2`) are expected to be violated: the violation shows that turning on works end to end and that a host mute reaches the device, so the properties are not vacuous.

## Heal model: listener heal loop and dead-publication path

`MediaHeal.tla` answers a different question from `MediaControl.tla`: if a publisher keeps its microphone on, does every listener eventually hear it, even when tracks are lost at the SFU, pulls fail, and sessions drop and rebuild? `MediaControl.tla`, `Sfu.tla` and `runs.txt` are unchanged, and `run.sh` runs both models.

### What the model describes

The model describes `origin/master` at `3f9fe4385` plus three things that are not on master. Nothing here ties the model to the code by an executable test, so it cannot detect drift.

- On master: `#rememberRecoveryIntents` and `#pauseRecoveredIntents` in `sdks/typescript/client/src/space-client/media-controller.ts`; `apply_live_target`, `apply_media_pauses` and the `enabled` projection in `apps/sync/lib/chalk_sync/live/episode.ex`; the API's publication ledger in `apps/api/internal/mediapublications/`.
- From the #716 branch, not merged: the listener heal tick and the publisher's own stall detection in `sdks/typescript/client/src/media/client.ts` and the receive-stall module beside it.
- Planned, not in code: the server dead-publication path (the API counts failed pulls of a gone track, reports it dead to Sync, the publisher republishes). Master already has a different absence path in `apps/api/internal/mediapublications/reconciliation.go` (three observations at least 2 s apart plus a 15 s grace). The model describes the planned path, not that one.

Actors: the publisher (the decided on/off rules, reduced to one source), Sync (owns the publication list `none | on | off | dead` and its versions, and the grant), the API with the SFU (the ledger and the track set; a lost track may linger without packets), and listeners (the heal loop). Faults, each with a budget and no fairness: publisher track lost at the SFU, listener subscription lost, a refused pull, receive-connection loss, publisher Sync-link drop, SFU session rebuild, a lost message, and a host mute. A joint cap `MaxFaults` keeps combined faults small.

### Properties

- **P5src (liveness).** If the publisher keeps the microphone on, stays connected and is not host-muted from some point on, then every listener eventually has some live publication pulled with packets rising, with capture on, and stays so (`<>[]`). It is stated at the level of the microphone, not of one publication, so a dead path that only marks the publication dead cannot satisfy it by making the property vacuous.
- **P5 (liveness).** The same for each single publication that Sync keeps listed as on while its publisher stays connected.
- **P4h (liveness).** Faults stop, delivery is fair: publisher and Sync agree again on on/off.
- **S5c (liveness).** A pulled publication that Sync lists as off or dead is eventually dropped.
- **P1, P1b (safety).** Capture implies the user wants it; and only the user's own on turns capture on. No heal, republish or recovery step does.
- **P1d (liveness).** A host mute that Sync has applied stops capture, also when it arrives during a reconnect.
- **P2 (safety), P4h.** An off is never lost across a publisher reconnect; publisher and Sync agree again.
- **S5 (safety).** The heal loop pulls a publication only if its own roster lists it as on.
- **S5b (expected violated).** Against Sync itself the listener's roster can be older than Sync's, so a listener may pull after Sync has revoked the grant (an off or a host mute) and before the listener sees it. The heal loop cannot rule this out; the check records it.
- **S5d (holds).** The heal loop never pulls a publication Sync lists as dead, even from a stale roster: the API reports a publication dead only after the SFU has lost its track, and a lost track cannot be pulled again. This holds because of that ordering in the model, not because the listener checks Sync.
- **P6 (safety).** Retry spacing stays within the cap. This is the check for the no-cap mutant, because without time eventual liveness does not depend on how long a backoff is.

### Fairness

Weak fairness only, on every repair step: deliveries, resends, reconnects, the heal tick (backoff, flat sample, drop, pull), the republish steps and SFU garbage collection. Faults, host mutes and user actions get none; their budgets bound them. Strong fairness is not needed: once faults stop, every repair step becomes enabled and stays enabled, so weak fairness already forces it. The model has no clock: a backoff, a flat sample count and a drop count stand for about 500 ms ticks.

### Mutants

Each removes one mechanism and runs the same property set; a full run writes the results to a heal summary table in `results/`.

- No flat-packet drop and re-pull, no receive-session reconnect, no server dead path, give up after 2 failures: each breaks P5src.
- No SFU expiry of silent tracks breaks P5src unless the publisher also detects its own lost track (`heal-nogc-selfdetect-P5src` passes).
- **No retry cap does not break P5src.** Without time, a longer backoff only delays the pull; with finite faults it still happens. P6 (retry spacing at most the cap) is the check that breaks (`mutant-heal-nocap-P6`). The model does not prove anything about how long a listener waits.

### Bounds and what is not proved

Default bounds: one listener, four publication ids, two user actions, each fault kind at most once, at most two faults together. The `deep-heal-*` rows add three faults together (one user action for liveness, so it fits in 8 GB), and two listeners (one fault, one user action, three publication ids). Two listeners at the default bounds (two faults, four publications, two user actions) did not finish: the run was stopped after 80 minutes on an 8 GB machine at over 7 million distinct states, so no result exists for that size. Liveness runs do not use symmetry. Not proved:

- Time. Backoff, the 7 s stall window, stale publication expiry and pending-publication timing are counters or absent. The model says nothing about how long a listener waits.
- More than two (three on the deep rows) faults together, more than two listeners, more than one source, camera, screen and recording.
- The planned dead path as built: the real thresholds and message formats are not known yet. Pulls in the real API do not check Sync's enabled state; the model's heal loop does (it pulls only what its roster lists as on).
- That the SDK or Sync implement any rule above. The model is not executable against the code.

### Run it

```sh
./run.sh                    # both models, default bounds
DEEP=1 ./run.sh             # plus the deep rows of both models
./run.sh heal-decided-P5src # one row
node trace-diff.mjs results/heal-sdk-today-P5src.txt   # the counterexample, one line per step
```

`heal-runs.txt` has one row per run: `name | check | expect | overrides`. The defaults are in `run.sh`; each run writes `results/<run>.cfg` and `results/<run>.txt`, and a full run writes the heal summary table. Run it on Instabox.

## Which rows describe the code

The model has two reconnect rules for the device. `decided` is the rule the product chose: an off is the device's decision and never fails, and the device resends it until Sync shows it off. `current` is the earlier SDK behavior: a failed off is neither queued nor sent after a reconnect. The SDK has since moved to `decided`: the `offDebt` field (`none | owed | sent`, `sdks/typescript/client/src/space-client/media-controller.ts:30`) shipped in commits `b04e6211f` and `f65821627`. So the `current` rows are a record of the pre-fix behavior. Their P2 and P4 counterexamples describe code that no longer exists, and they stay in `runs.txt` to prove that the check can still find those bugs. Treat the `decided` rows as the ones that describe the code.

## Covered functions

This model has no `anchors` file, so drift is found only by reading the functions below.

All paths are under `sdks/typescript/client/src/space-client/`.

- The `OffDebt` type and the `offDebt` field are the model's owed off. A user off makes it `owed`, Sync accepting an off makes it `sent`, Sync showing the source off or accepting a newer on makes it `none`, and a `sent` off that a snapshot still shows on becomes `owed` again. A failed on, a reset and a reconnect leave it alone. This is the `decided` rule.
- `#failRevision` settles a refused or timed-out revision.
- `#resumePendingActions` and `#rememberRecoveryIntents` are the reconnect resend: the device resends its offs and takes every on from Sync.
- `CameraState` and `#transitionCamera` are the local capture stop that P1 relies on.
- The UI state shown as pending until a Sync snapshot shows the source on is P3.

The Sync side (`apps/sync/lib/chalk_sync/live/episode.ex`, `apply_live_target`, `apply_media_pauses`) and the SFU side (the API's publication ledger) are in the model but not covered by any check here.

## Run times and the CI subset

The full run has 17 `runs.txt` rows and 33 `heal-runs.txt` rows and takes about 15 minutes. The script exits non-zero if any row's outcome differs from the `pass` or `violated` in its table.

CI runs a bounded subset in `.github/workflows/formal-models.yml`. The run script takes row names, and then it does not overwrite the summary files:

```sh
tools/formal/media-control/run.sh dist-decided-safety-1src atomic-decided-safety-1src legacy-P2-1src legacy-P4-1src legacy-P4-drop-1src mutant-adoptSync-P1 mutant-optimisticUi-P3 witness-on witness-hostmute
```

The subset covers: P1 to P3 on the decided rule with both authority models, the `current` P2 and P4 counterexamples, the two broken variants that must break P1 and P3, and the two witnesses that show "on" is reachable. The slow P4 live rows (`*-live-*`) and `heal-*` rows run in the full local run only. Run those locally when a change touches the resend path or the heal loop.

`DEEP=1 tools/formal/media-control/run.sh` also runs the `deep-*` rows with several sources (about 20 minutes more).

## Replay against the real code

The retained Stop-wins test drives the real media controller through a late Enable result and a Sync recovery:

```sh
cd sdks/typescript/client && pnpm exec vitest run src/space-client/media-convergence.test.ts
```

A failing `decided` row is a finding. Replay its steps in a focused case with the fake Sync and SFU clients. If the replay does not show the bug, the model is wrong: find the step whose guard differs from the code.

## Read a failure

Give the TLC output to `node tools/formal/media-control/trace-diff.mjs results/<row>.txt`. It prints the steps as changes between states.

**A `decided` row now fails.** Replay it. If the replay shows the bug, report it with the steps in plain words. Do not weaken a property.

**A `current` row now passes.** The model of the old rule drifted. These rows are historic, but a change to `MediaControl.tla` that makes them pass has probably removed a guard that matters to `decided` too.

**A mutant row now passes.** The check lost its power: the guard that the mutant removes no longer matters. Find the action that lost a condition.

**A witness row now passes.** The state that a property talks about is no longer reachable, so the property proves nothing. Fix the model first.

## Change the model on purpose

1. Change the action in `MediaControl.tla` (or `MediaHeal.tla`) to say what the new code does.
2. Update the sections here that describe it.
3. Run the full run script locally. All rows must meet their expectation. The committed `results/` files are regenerated by a full run, and only a full run should update them.
4. Move the sync commit in the skill.

## What the model leaves out

- Time. Timeouts, resend delays and the SFU's absence detection are "any time later".
- One participant and, in the normal rows, one source. The multi-source rows are `deep-*`.
- The media client itself: peer connections, codecs, device selection, the screen share picker. The model sees only on, off, publish and unpublish.
- Camera and screen share specifics in `CameraState`. They are checked as another source with the same rules.
- The connection lifecycle that decides when the link drops and returns. `client-recovery-formal` covers that. This model treats drops as a budget (`MaxDrops`).
- The heal model includes parts that are not on master: the listener heal tick and the publisher's stall detection (branch #716) and a planned server dead-publication path. They are listed above. Its result holds for that design, not for what runs today.
- Versions of the TLC tool: the committed `results/` files came from a newer TLC build than the pinned v1.7.4. State counts differ for the heal model, the outcomes do not.
