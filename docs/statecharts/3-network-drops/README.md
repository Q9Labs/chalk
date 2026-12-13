# Flow 3: the network drops mid-class and recovers

> Persona note: "teacher", "student", "class" and "the host" are an illustrative classroom scenario; the product roles are owner, collaborator and observer. See [the statecharts index](../README.md).

A student's connection drops, or their device goes to sleep, and the call has to take them back. `NetworkDrops.tla` is the TLA+ model, `NetworkDrops.cfg` lists the rules TLC checks, `NetworkDrops.view.mjs` gives the chart its words, `chart.mmd` is the Mermaid text and `chart.svg` is the rendered chart. The header of `NetworkDrops.tla` names the code that each step mirrors.

Make the files again with the `/statechart` skill from this folder, then render `chart.mmd` with `pele@1.9.0` as the skill's render reference describes. Use a new `OUT` folder outside the repo and copy `chart.mmd` here.

```sh
/statechart NetworkDrops.tla --config NetworkDrops.cfg --view NetworkDrops.view.mjs --out OUT
```

## Rules that hold

- **The "You left" screen shows only to a student who pressed Leave.** When a seat lease runs out, the server queues the same `participant_leave` operation as a pressed Leave, so the client cannot tell the two apart from the event. It tells them apart by its own state: `settleTerminalSnapshot` (`sdks/typescript/client/src/connection/lifecycle.ts`) sets `timedOut` when the student's own `participant_left` arrives while the student is still in the call. A pressed Leave moves the client to `leaving` first, so it never sets `timedOut`. Before the client ends a call on a lost seat it asks the API what became of it (`seat_lapsed` on the participant's own `episode-status` read). Only a lease that ran out while the Episode goes on answers yes, and then the client joins again by itself, at most once a minute (`rejoinLostSeat` in `sdks/typescript/client/src/connection/lifecycle.ts`, spaced by `sdks/typescript/client/src/connection/seat-rejoin.ts`), so a browser that froze a hidden tab brings the student back without a button. A host removal, another tab's takeover and a pressed Leave never answer yes. A rejoin the app refuses ends on the same screen as before. The web then shows "You were disconnected from <call>" with a Rejoin button (`timed-out` in `sdks/typescript/react/src/components/chalk/StatusSurface.tsx`). `NetworkDrops.broken.cfg` runs the old code, where the same path ended on "You left", and TLC reports `LeftOnlyWhenYouLeave` broken there.

- **A page back from a long sleep never restarts ICE against a closed media session.** A locked phone or tablet stops answering ICE, and the SFU closes its session about 20 seconds later (ICE timeouts of 5 s and 15 s in `features/media/sfu/internal/media/peerfactory.go`). When the page returns after at least 15 seconds hidden and its connection is not up, `HiddenPageResume` (`sdks/typescript/client/src/media/hidden-page-resume.ts`) replaces the session at once through the existing replacement on the held seat, and suppresses the in-place ICE restart that could only fail. `NetworkDrops.dead-restart.cfg` runs the old code, and TLC reports `NoRestartAgainstClosedSession` broken there.

- **Nobody sees "Connection lost" and Rejoin while the server still holds their seat.** The server holds a seat 120 seconds after Sync last renewed its lease, which it does on every other ping (`apps/sync/lib/chalk_sync/stateholder/postgres/presence.ex`) and the API sweeps expired leases every second. A Sync recovery keeps trying for 125 seconds from the moment it starts (`SEAT_HOLD_MS` in `sdks/typescript/client/src/connection/lifecycle.ts`), and it starts after the last renewal, so it gives up only once the seat is gone. Sync that comes back while the seat is held takes the student straight back into the call; Sync that comes back after the server let the seat go gets the student's own `participant_left` and shows "You were disconnected". `NetworkDrops.short-recovery.cfg` runs the old code, where recovery gave up after 60 seconds, and TLC reports `NoRejoinWhileSeatHeld` broken there.

The mute rule holds in the model: a microphone the student turned off stays an owed "off" until Sync shows it off (`sdks/typescript/client/src/space-client/media-controller.ts:49-62`). The model repeats those rules, so it cannot find a bug in the rules themselves.

## What the chart hides and leaves out

It hides no step except the closing no-op at the end states. It leaves out the stage where Sync is back but the video is still reconnecting, the episode ending while the student is away, the automatic rejoin after a lapsed seat, which comes back with microphone, camera and screen share off (`tools/formal/client-recovery` checks the rejoin), and the Rejoin button. It also leaves out a Sync database blip: the sweep then ignores leases for 120 seconds, so a seat can outlive a recovery that gave up, and that student still needs Rejoin.
