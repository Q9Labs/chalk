# diagnose: questions about calls, answered with proof

`pnpm diagnose` answers "what went wrong, for whom, and how sure are we" about Episodes, join attempts, jobs, and the days of a Space, a Tenant or the platform. It prints a compact line format built for agents (every line starts with a keyword or a handle you can grep or pass back), and `--json` gives the same view as one versioned object. `pnpm diagnose:call <episode-id>` is the older single-call report; `diagnose call` runs it too.

For a live incident, start in Axiom with the trace or request ID ([Follow an incident](observability.md#follow-an-incident)). Reach for `diagnose` when you want a verdict you can trust about one Episode, or to sweep a fixture world.

## Worlds

Every command except `call` reads one world:

- `--fixture nov18` (or a path to a world module) reads a fixture world, which is plain data. Every command works on a fixture.
- `--live --tenant <uuid> --episode <uuid>` reads one Episode from the real stores, read-only, and opens its `episode` view unless you name another command. It needs `CHALK_DATABASE_URL` for the declaration and seats, `AXIOM_TOKEN`, `AXIOM_ORG_ID` and `CHALK_LOG_DATASET` for the rows, and reads each seat's client watermark from the telemetry ledger. Its `episode` view runs the same engine as `diagnose call` over those rows and can only make the proof kernel's outcome worse: a broken or degraded engine verdict overrides it, but a clean one never lifts the kernel's `unknown`, so a seat whose watermark has not caught up (a blind spot) stays unknown. Across Episodes, live mode has `sweep` (below); `attempt`, `day`, `space`, `tenant`, `platform`, `pattern` and `window` still need a fixture.
- `--live --tenant <uuid> --recording <uuid>` reads one Recording's pipeline jobs (capture, render and transcription) from Postgres through `apps/api/cmd/recording-evidence`, and their log rows from the log store by `recording_id`. It needs `CHALK_DATABASE_URL` and the Axiom variables above, and answers `job`, `check`, `evidence` and `resolve`. Postgres is read as complete at the time of the read, so a job's verdict can be healthy; the log rows stay partial.
- `CHALK_LOG_FILE=<path>` replaces Axiom with a file of JSON log lines (one kernel row per line), for a local stack or a test.

### Credentials for production

`pnpm run diagnose:prod <args>` runs `diagnose` with production read credentials that the 1Password CLI (`op`) injects, so no value is printed or typed. It reads `~/.config/chalk/diagnose-prod.env` (or the file `CHALK_DIAGNOSE_ENV` names), which holds 1Password references, never values, and stays out of the repo so every checkout and worktree shares it:

```sh
CHALK_DATABASE_URL=op://<vault>/<production database item>/credential
AXIOM_TOKEN=op://<vault>/<Axiom query token item>/credential
CHALK_LOG_DATASET=<production log dataset>
```

Every database read runs in a read-only transaction. A URL with `sslmode=verify-full` and no `sslrootcert` verifies the server against the system's roots when `~/.postgresql/root.crt` doesn't exist, since libpq has no roots of its own; set `PGSSLROOTCERT` to use another file. `AXIOM_ORG_ID` is needed only with a personal Axiom token. Without the file, the wrapper prints the lines to write and exits 69. The `next:` lines a view prints name `diagnose`; run them through `pnpm run diagnose:prod` too, since the credentials live only in the wrapped process.

```sh
pnpm run diagnose:prod --live --tenant <tenant uuid> --episode <episode uuid>
pnpm run diagnose:prod call <episode uuid>
```

### What is broken in production right now?

```sh
pnpm run diagnose:prod sweep --live --since 30m
pnpm run diagnose:prod sweep --live --tenant <tenant uuid> --from 2026-12-07T13:00Z --to 2026-12-07T15:00Z
pnpm run diagnose:prod sweep --live --since 24h --exclude-tenant <tenant uuid>
pnpm run diagnose:prod sweep --live --since 6h --person "<part of a display name>"
CHALK_LOG_FILE=rows.ndjson node scripts/diagnose-call/diagnose.mjs sweep --live --since 24h
```

`sweep` is a grouping view over the same engine `diagnose call` runs (`scripts/diagnose-call/index.mjs` `diagnoseRows`): it reads the window's Episodes from Postgres and their rows from Axiom in two queries (events, and the node's `sfu.media.*` stats), groups the rows by Episode, and judges each Episode exactly as `call` would, so the two never disagree. With `CHALK_LOG_FILE` set it reads the window from that file of rows instead (the database rows included) and runs offline. `--tenant` narrows it to one Tenant and `--exclude-tenant` (repeatable) drops Tenants. `--person` (repeatable) keeps only the Episodes where some seat's display name holds one of the given names, case-insensitive, and prints each of them in full, clean or folded synthetic traffic too, so the call someone complained about is right there; the head line says `person=<name>` and `--json` carries `person`. A repeated `--tenant`, an unknown flag or a flag with no value exits 64.

Each Episode gets the outcome `broken`, `degraded`, `unknown` or `clean`, its start and end as calendar dates (`2026-12-07T14:40Z`), each person with their role, device, browser, country and round trip, a `capacity` line, then its findings and the `next:` commands that open it. Episodes sort broken first, then degraded, then unknown. More than three degraded findings or notes of one kind about one person print as one line with `x<count> until=<time>`; `--json` keeps each. Synthetic traffic (a Tenant named like a prober, proof, load test, smoke, canary or bot, or an Episode whose every seat is an `agent` identity) and bursts (five or more one-seat Episodes of one Tenant, each starting within 10 minutes of the one before, such as an app store's pre-launch devices opening a public Space) fold into one line per Tenant with their finding codes, unless `--tenant` asks for it. `--strict` counts folded Episodes only when `--tenant` names their Tenant.

When the sweep shows both bad Episodes (broken or degraded) and clean ones, `outliers` lines above the Episodes say what separates them, such as `outlier field=os by=people shift=0.63 top=ios(86% bad 6/7 vs 23% clean 3/13)`. Tenant, end reason, media plane, region and node count Episodes; device, browser, country, role, round trip and TCP count every person in those Episodes, so one large class weighs as much as its people. The shift is the largest difference in share that one value has. A difference two random groups of those sizes often show is left out, `none` means nothing separated them, and an outlier is a lead to check, not a cause. `--json` carries the same comparison as `outliers`, which is `null` when a side is empty.

When anyone's Sync connection went silent, `silent` lines above the outliers count the people on IPv4 and on IPv6 it happened to, each person once however many calls they were in, and the countries, such as `silent-path ip=ipv6 silent=8/35 (23%)`. The first line names the address family that goes silent more often than the other by more than chance: that is a network path to look at before Sync. The sweep reads Sync's spans of the call sockets for this.

Someone who sits in three or more calls at the same moment, such as a school's observer account, is a `watcher` (`scripts/diagnose-call/live/watchers.mjs`). One dropped laptop would otherwise mark every call they watch as broken. Each watcher gets a line under the head line, their findings stay on every call, and a call that looks worse with them says `outcome=broken without_watchers=clean`. The head line's counts, the order, `outliers` and `diagnose release` use the outcome without watchers. The outcome itself stays the one `call` gives, and `--strict` goes by it. A watcher is known only by the calls of the window, so a very short window can miss one.

A finding prints as `level code who time [recovered] detail`. Its level comes from `scripts/diagnose-call/kinds.mjs`: a join, connection or node failure the person got past (one of their seats connected again afterwards) drops one level and says `recovered`, so the worst unrecovered failure ranks first. The `capacity` line gives the node the Episode was placed on and why, the size it was booked at against the most seats it had at once, the packets per second the node reserved for it (`sfu.camera.plan` `ceiling_packets`) against what it carried at its busiest minute (ingress and transport counters), and any join the node refused with the reason.

A person who heard or saw little is a fault only when there was more to get, and the rows have to show it:

- `media_silence` needs media the viewer was owed. A track is owed while its packets reached the node, its publisher had it unmuted, and the viewer's page was in sight for video. Sound counts by its packets, so the finding says how many seconds of sound were missed next to how long the gap was, and a gap that missed 5 seconds or less is no finding. A sender whose packets never reached the node also counts, as a failed uplink. The node's `source_inactive` pause proves neither: the node gives that reason for a muted source, a closed one, and one that sent nothing for 5 seconds.
- `starved_viewer` needs video under the floor, plus one of four things: the node held a track back for congestion most of the time, the viewer got less than half of a track (a tenth of its packets when it sends several simulcast layers) both over the whole run and over its middle, its camera pictures were frozen a tenth of the time, or half of the time most of the sender's video never reached the node. A still slide runs just as low and is fine. Freezes on a screen share prove nothing, because a still screen sends no frames. A publisher's browser fills a quiet link with copies of old packets; the node counts them in `repaired` without having asked for them in `nack_requested`, so they are left out here and in `uplink_degraded`.
- `publisher_silent` needs a microphone or camera that was on, neither muted nor closed, while less than its keep-alives reached the node. A person with everything off is no finding. A shared screen counts only when no picture of that share ever arrived, whatever an earlier share sent.
- `audio_stuck` is the client's report of a track that does not play. It is broken when the viewer missed more than 5 seconds of sound of a track the node was receiving, or when a microphone that was on sent nothing while its publisher's other media arrived. It is a note when the viewer's own stats show the track playing up to the report, or when the publisher's connection was down. Packets that arrive are not enough: the stats have to say `playing`, or show decoded sound. A report on a page whose browser refused to play, and that has played nothing since, belongs to its `autoplay_blocked`.
- `audio_silent` over tracks that decoded to silence needs someone else to have heard sound in one of them, or a microphone that sent sound most of the time. A quiet person and a shared screen that plays nothing also decode to silence. It is a note for a listener whose sound worked earlier and who never took part, because that is what a volume turned down to nothing looks like. The rows cannot prove that it was.
- `autoplay_blocked` is one finding for each stretch the browser refused to play sound. It is broken when the person had published, written in the chat, used a control or heard a sound. Before any of that it is a note, because the page is still waiting for its first click.
- `nobody_heard` (degraded) is a call where two people were together for a minute or more, nobody sent a microphone, camera or screen, and at least one microphone was blocked. The node's rows have to prove the silence, and the read has to cover the whole call.
- `mic_blocked` is the note for a person whose browser or device blocked the microphone and who never sent one. An observer who never means to speak looks the same, so it is no fault by itself.
- `sync_silent` is the Sync connection (chat, raised hands, who is muted) getting no answers for 4 s or more, which the person reads as "Reconnecting" while they still hear everyone. It says whether sound and video kept flowing, whether Sync still heard the person, whether anyone else went silent at that moment, and the network path: IPv4 or IPv6, and the Cloudflare location. It is a note when sound and video stopped too.
- `nobody_published` is the note for a Recording with nothing in it: the row says `nothing_to_record`, or an older row says `capture_empty` or `capture_stopped_before_completion` and the node's rows prove nobody had anything on. Without that proof, or when the read stopped before the Episode did, it is `recording_failed`.
- `dropped` and `connection_expired` are notes when the person went: the client's last record says `page_closed` or `left` before its media stopped, or the page was out of sight when it ended and the person never came back. A page that ended pinged Sync until its socket closed, and the node lost its media with the socket. A network can cut a socket too (`transport_error`), but then the pings had stopped before or the media went on. Such a socket, one that timed out, a client that was reconnecting or said `connection_lost`, and a person who came back to a dead call keep them broken.
- `never_connected` is a note when no browser ever opened the seat, and its person got in on another one or never arrived.

A seat's `reconnect` finding says what reconnected by the SDK's mechanism (Sync, media, media with an ICE restart, or a Sync digest resync), each outage the client reported with `recovery_succeeded`, how many attempts never reported coming back, and the platform change within 5 s before an attempt on the same page load's clock (the browser went offline or came back online, the tab was hidden or shown, the app went to the background). A `sync_join_loop` (broken) is a person whose two or more consecutive seats each failed to open Sync while joining over at least a minute, each retry made within 2 minutes of the failure before it (a later retry is a separate visit, and the time away is not a lockout); every run of failed seats is measured, and a later seat getting in does not lower it, because the person was locked out for that long. It cross-checks Sync's own records. Sync's traces, which `diagnose call` reads, log a socket once its token names a seat (`sync.websocket.authenticated`, before admission and recovery) and when it closes, so no socket there for any failed seat, while other seats reached Sync around then, says the upgrades stalled before they reached Sync. An authenticated socket only proves it reached Sync; only a `sync.socket.live` fact proves it went live. The sweep reads only the relayed facts (`sync.socket.live`, `sync.socket.closed`), which Sync writes after admission, so there their absence leaves the question unknown and points at `diagnose call`. Each failed seat's `seat` note says the same for that seat.

`diagnose call` names a seat as `Participant <short hash> "<display name>"` in the verdict, findings and each timeline header, with control characters in the name printed as visible `\u` escapes.

Client reports are reported, not ledger-checked, so `clean` means no report arrived, never that the call was healthy. The sweep reads rows by Episode id only, so a blocking `gap` line says when a source sent nothing; `diagnose call <episode uuid>` also follows connection, journey and trace ids. `--json` prints the same judgement, and `--strict` exits 3 on a broken or degraded Episode and 2 on an unknown one.

### Did a deploy break it?

```sh
pnpm run diagnose:prod release
pnpm run diagnose:prod release --service sfu --window 1h
pnpm run diagnose:prod release --at 2026-12-23T14:00Z --window 1h
```

`release` takes the last deploy that left a marker, or the moment `--at` names, and compares the same length of time (30 minutes unless `--window` says otherwise) before it started and after it ended: the Episodes that began on each side, the share that were broken or degraded, and the p95 of the node's own leg of each unmute. Episodes open while the deploy ran are counted apart, because the deploy itself may have cut them. Each Episode is judged over its whole length, also past the window, so a sweep of the same window, which stops reading at its end, can call a long one clean. Episodes the rows cannot judge stay out of the share, and synthetic traffic and bursts stay out of everything, since every release runs its own proof calls right after it. Until the window has passed, both sides are cut to the time there is.

`diagnose call` prints a `Release:` line for each service deployed in the 24 hours before a broken or degraded call's last fault. [Deploy markers](observability.md#deploy-markers) says where the rows come from.

## Simulate a fault

`scripts/diagnose-call/sim/` runs every reader (`call`, `--live`, `sweep`) over the same simulated Episodes. All three judge through one engine, so the suite proves each reader hands it the same rows: every fault must be named, at the same level and for the same person, by all three. `node --test scripts/diagnose-call/sim/` runs it in a few seconds, and the diagnose lane runs it on every PR that touches a producer.

- `scripts/diagnose-call/sim/timeline.mjs` writes one Episode as a timeline (seats, client telemetry, SFU, API and Sync lines, durable outcomes, Recordings) and builds every store from it: the Axiom rows, the Postgres state and the telemetry ledger. `scripts/diagnose-call/sim/engines.mjs` feeds each engine the way its real reader does.
- `scripts/diagnose-call/sim/faults.mjs` is the fault library. Each fault says which findings it must produce (kind, level, person), which kinds it rules out, and which engines must name it. Add a fault there when production shows a new failure, before you fix the rule. `scripts/diagnose-call/sim/faults-lookalikes.mjs` holds pairs: a harmless case that once raised a false alarm, next to the real fault that looks like it. When you quiet a rule, add both.
- `scripts/diagnose-call/sim/invariants.test.mjs` checks properties that hold whatever the call: every produced kind is ranked, every field a rule reads is produced, every emitted event is read or listed in `scripts/diagnose-call/sim/unread-events.json`, and shuffling, replaying, time-shifting or adding another Episode's rows never changes a verdict.
- `scripts/diagnose-call/sim/inputs.test.mjs` fails Axiom, psql and the ledger command the ways they really fail, and expects a blocking gap or exit 69, never a clean verdict.

The suite has no `todo` or skipped parity assertion: a known flaw is fixed in the same change that adds its fault.
