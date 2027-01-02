# Recording and transcription

A Recording moves from a durable start command through encrypted capture,
rendering, download, transcription and temporary-source cleanup. This document
keeps the decisions behind that pipeline and its release boundaries. Routes live
in the API contracts, and the code is under `apps/api/internal/recorderworker`,
`recordingpipeline`, `transcripts` and `apps/transcription-dispatcher`.

Related: [duration limits](recording/duration-limit.md), [completion recovery](recording/completion-recovery.md), [whiteboard assets](recording-whiteboard.md) and [managed releases](managed-release.md).

## Shape

```mermaid
flowchart LR
  participant[Participant UI] --> sync[Sync recording plane]
  sync --> api[API control plane<br/>Postgres authority]
  api --> fleet[External fleet reconciler]
  fleet --> capture[Disposable capture worker]
  capture --> temp[Private R2<br/>encrypted sequenced bundles]
  temp --> render[CPU render worker]
  temp --> prepare[API transcription preparation]
  render --> artifact[Private R2<br/>MP4 + transcript source]
  prepare --> artifact
  artifact --> dispatcher[AWS Lambda dispatcher]
  dispatcher --> asr[OpenRouter / MAI-Transcribe-2]
  asr --> api
  dispatcher --> cleanup[Durable cleanup]
```

Postgres is the sole authority for intent, admission, assignments, leases, fences,
attempts and terminal state. R2 is an object store, not a queue. Workers are
disposable executors with short-lived workload identity and object-scoped grants.
They never hold reusable cloud control, KMS or R2 credentials. The API verifies
every reported object independently before it commits completion.

## Decisions

| Decision                                                              | Reason                                                                                                                        |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Durable control facts precede external work                           | A retry, crash or provider timeout cannot invent or lose acknowledged Episode state.                                          |
| Jobs use generation, fence, lease and compare-and-set completion      | Late or replaced workers cannot overwrite newer truth.                                                                        |
| Provider inventory is reconciled outside the infrastructure stack     | Pools scale and replace nodes quickly, while the Alchemy recorder stack keeps owning immutable policy, caps and firewalls.    |
| Workers get one-time bootstrap and job-scoped authority               | A compromised media worker cannot create infrastructure, list a bucket or decrypt another Recording.                          |
| Capture stores encrypted sequenced bundles, with explicit gap bundles | Work resumes after a handoff, and a pause, absent track or handoff stays on the timeline instead of silently shortening it.   |
| Presentation facts and the UI build hash are frozen before render     | A retry renders the same layout and assets, not whatever the web release serves now.                                          |
| Render is CPU-based (`libx264`)                                       | It met the measured deadline, and a GPU dependency was unnecessary.                                                           |
| Transcription preparation runs inside the API                         | It only copies Opus packets into Ogg, so it needs no FFmpeg or render machine, and the API already unwraps every capture key. |
| One pinned transcription provider per attempt                         | Failover cannot silently change privacy, residency, output shape or billing.                                                  |
| Transcript finalization and source cleanup are durable jobs           | Provider success is not a complete customer artifact, and cleanup survives partial failure.                                   |

A stored packet whose time its track has already filled never costs the recording or its transcript. The decoder and the transcript's preparation leave such a sound out, because two sounds cannot share a moment. They keep such a picture and show it right after the one before it, because every later picture needs it until the next key frame. When five in a row are behind, the sender's clock has jumped back, and the track goes on from where it was. Only the first four sounds are lost then. Each track that has any logs `recording.track_time_regressed` once, as an error when they are more than 1 percent of its packets. The line names how often and how far the clock jumped, and whether it jumped to before the start of the recording (`jumped_before_start`), where pictures stand still. For the packets left out or held, the decoded media index has a `timestamp_regression` discontinuity.

The render worker image and the API's allowed presentation UI hash must move
together. Treat them as one release tuple.

## A class with more people than a plan holds

A capture plan holds ten participants. A class can have more, because someone who closed the tab and came back has two entries until the old one's presence lease ends. A plan with too many entries never fails the Recording: `apps/api/internal/adapters/postgres/recording_capture_plan_places.go` chooses ten each time it builds a plan.

- **Who keeps a place, in order.** Whoever shares a screen, the teacher (`endEpisode`), people who are connected, people whose browser stopped answering, and last the old entries of someone who came back. Of the connected people, those with sound or picture on come first, then those who joined first. Somebody counts as gone after 100 seconds without a presence renewal. That is later than Sync closes a silent socket, so a browser that renews late keeps its place. Of those who are gone, the longest gone loses its place first. Someone on two devices at once keeps the one with sound or picture on, and the later one when both have it. The teacher keeps both.
- **What the Recording says.** The `metadata.participants_left_out` field of the Recording lists the participant IDs of everyone who was connected with sound or picture on while the plan had no place for them, for all or part of the class. It is absent when nobody was left out. The list is written beside the plan, so a plan never waits for it or fails with it, and a note that could not be written is tried again at the recorder's next read. They stay in the video as a participant without sound or picture.

## Capture beside the SFU

An Episode on the Chalk SFU can have its capture run in a worker that stays on the SFU's node, so a Recording starts when that worker next polls, not when an on-demand machine boots. The worker is the same `recorder-capture` binary and the same claim, lease, fencing and bundle path as a fleet worker. What differs is placement and identity.

- **Placement is in the claim query.** A worker registered for an SFU node claims only the captures of Episodes bound to that node. Every other worker leaves a capture to the node's worker while that worker reported ready within the last 35 seconds and has a slot free for it (`recording_captures_held_colocated`). Free slots are the worker's `ready_capacity`, which counts busy ones, minus the captures it has leased. A node never holds more waiting captures than that, first asked first, so the next class of a full node goes to the fleet at once.
- **The grace runs from when the capture could be claimed.** That is the latest of its creation, its retry time and, for an automatic Recording nobody has claimed yet, the first confirmed publication. Before that publication the capture keeps its place on the node without a limit, because no machine could take it either. `CHALK_SFU_COLOCATED_CAPTURE_GRACE_SECONDS` later, or at once when the worker is stale or closed, the fleet claims it.
- **A failed attempt retries on its node, then goes to the fleet.** Every attempt's owner is already recorded when the claim is made (`recording_job_attempt_authorities`). A capture whose attempt on the colocated worker ended in a reported failure or a lapsed lease goes back to that worker, which already holds the call, and the fleet waits for it as it does for a first attempt. The worker spaces its retries 5 s, then 15 s, then 30 s apart. Once three attempts on that node failed within ten minutes (`recording_job_attempt_failures`), or the worker stops reporting healthy, the next attempt belongs to the fleet at once, so a worker that reports ready but cannot capture does not keep the class. Failures spread over a long class leave it on the node, and ten minutes after the failures the node may try again.
- **A recorder that restarts takes over at once.** Before it claims, it takes a lock on the host that the kernel frees only when its holder is dead (`takeHostLock`, one abstract Unix socket per worker), so it knows that the process before it is gone. Then it registers with the API (`/process`), which ends the capture leases of that worker, so the next attempt starts in seconds instead of when the leases lapse. A crash still counts as one failed attempt of its node, with the error code `recorder_process_ended`.
  - A process takes the number after the one it read, and only if that is still the stored one. No clock is involved, and a late request of a dead process fails by itself. The random process ID makes a repeated request safe.
  - Ending a lease changes its token, which every write compares, so a dead or replaced process can store nothing more (`TestEveryStatementThatTakesALeaseComparesTheJobsToken`). Only captures of that worker end. A job of another kind would keep its lease until it lapses, but the worker's certificate lets it claim captures only.
  - A registered process names itself in the `X-Chalk-Recorder-Process` header. If another one registers, it gets `worker.process_replaced`, stops its captures and ends.
  - While an older process still runs, the new one waits and logs `recorder_process.waiting`, at once and then once a minute. A planned stop works as before: the old recorder hands its captures back and the new one finds nothing to end.
  - Workers on machines of their own keep no registration. After a crash there, and on a node that never returns, the leases lapse as before.
- **A capture never gives up while the class runs.** After ten attempts in a row that stored no media it tries once every five minutes until the class ends (`recording_capture_slow_retry_at`, log event `recording.capture_retries_slowly`, production alert `recording-stalled`). Stored media starts the count again and puts it back on the quick pace. It keeps its reservation in between, and takes no recorder slot from another class: it holds no lease, and the line for a free slot leaves it out until its next attempt is due. At the stop it is finished from what is stored and `capture_completeness` reads `partial`, or it fails if nothing is stored. The reservation, four hours at most, still bounds how long a class is recorded.
- **Saving a moment for the video never undoes the class's own change.** A page turn, writing or a card that cannot be saved within 200 ms leaves a row in `recording_capture_misses`. While the class is recorded, the maintenance cycle saves what is up now again within about a minute. Each limit of a video leaves one miss per Recording and one warning at 80%. All of it goes to the internal team only (log events `recording.capture_missed` and `recording.capture_near_limit`, production alerts `recording-incomplete` and `recording-near-limit`).
- **A capture is finished under its newest epoch with a key.** A recorder asks for a key when it stores its first bundle, so the attempts that stored nothing leave epochs no renderer could open (`recording_capture_finish_epoch`). This also holds when the last attempt stored nothing and then ended with the class.
- **A job without its key or presentation holds up nobody.** A claim for a render or a transcription passes over it. The API logs it once as `recording.job_passed_over`, with what is missing, and it ends at its own deadline.
- **Demand ignores held captures.** A capture the node's worker records, or that is held for one of its free slots, adds no fleet demand, so the reconciler does not boot a machine for it. When the node is full, the grace passes, the worker is unhealthy, or three of its attempts failed within ten minutes, the capture counts again and the fleet scales for it. A capture between two attempts whose reservation ended counts only from the stop, because until then nothing can claim it.
- **Identity matches the fleet's, in a registry of its own.** The worker presents a client certificate with one SPIFFE URI `environment/<env>/capture/<worker id>`, verified by the same `workeridentity.Verifier`. The ID is derived from the environment and node (`workeridentity.ColocatedWorkerID`), and the API registers it at start in `recording_colocated_capture_workers`, which the worker routes check next to `recording_fleet_nodes`. The rows are not in the fleet table because earlier releases read that table as the DigitalOcean fleet: a row there would stop an earlier reconciler and let an earlier claim query hand the worker any node's captures. The registration is revocable: revoking it stops the worker at its next request, and a restart of the API never reactivates it. The certificate comes from a capture CA of its own, apart from the SFU service CA, that the bridge trusts. `infrastructure/sfu/ci-secret publish` issues one per line of the deploy bundle's `nodes` (`<address> <node ID>`), valid for 90 days, and a release installs the node's own; an operator `deploy` issues a fresh 30-day one. `scripts/releases/sfu_nodes.py --require-certificates` refuses a release 15 days before any of them expires. A fleet worker's certificate lasts 12 hours and renews itself.
- **The switch gates new claims only.** `CHALK_SFU_COLOCATED_CAPTURE` off stops the worker claiming and makes the fleet take every capture. A worker that holds a lease keeps its heartbeats, bundle commits and completion until the capture ends, as long as its registration is not revoked.
- **A worker outlives a rollback of the API.** An API that says when a track ended puts `X-Chalk-Capture-Track-Ends` on every answer about a capture plan. When an answer comes without it, the worker, on a node or in the fleet, asks every 0.2 seconds instead of every 3 and logs `recording.capture_plan_questions`, until the header is back. The recording then misses at most about 0.6 seconds before a mute and at its end. The first question after a failed one is just as short. So a mute or an end costs more, up to 6 seconds and the time the API was away, only in the first second after a rollback that broke the connection. If the API answered the waiting question before it went, the next one is still slow, and that lasts 3 seconds. Nothing after a mute is stored in either case.
- **The fleet never lists it.** The reconciler reads only the fleet table, so it can neither scale nor delete a colocated worker.
- **Window nodes have one too.** The window controller registers the worker beside each window node it creates and issues its certificate, which the Droplet receives at launch; deleting the node revokes it. A window node stays undeletable while a capture of one of its Episodes holds a lease, so the worker can persist the last bundle after the class ends ([Capture beside a window node](operators/sfu-window-capacity.md#capture-beside-a-window-node)).
- **The ledger shows the claim.** A claimed capture writes `recording.claimed` to the start journey, with `claim_lag_ms` (available to claimed), `placement` (`colocated` or `fleet`) and the attempt number.

The switch is `CHALK_SFU_COLOCATED_CAPTURE`. Off, the claim and demand queries behave exactly as before and the on-demand fleet takes every capture.

### Rollout and rollback

A release installs the worker with the SFU. When the deploy bundle has a `capture.conf`, `scripts/releases/sfu_nodes.py` also checks each node's worker: it is behind when it is missing, not running, started with another identity than the bundle's, or runs an image older than the last change to `cmd/recorder-capture` or a package it imports. A node whose SFU is behind gets the whole deploy, which installs the worker too. A node whose SFU is current, or newer after a rollback, gets `deploy --worker-only`, which installs and restarts only the worker and leaves the host firewall and network settings to the running SFU, so fixing a worker never rebuilds or restarts an SFU. When the bundle's worker reads the capture tap and the running SFU opens none, a current or newer SFU is still never redeployed for it, because on a rollback the target's build may not open the tap: `deploy --worker-only` takes that node's worker off (it exits 3), the fleet records the node's Episodes, and the release says the tap needs a separate deploy of an SFU build that opens one. Only an SFU whose source is behind gets the whole deploy, which opens the tap. A worker the control plane still revokes exits 78 once started and stays down, and the release accepts that. `infrastructure/sfu/readyz` reports the worker as `captureWorker`: `installed`, the unit's `state` and last `exitStatus`, the `revision` of its build whether or not it runs, while it runs the SHA-256 of the identity it started with (`certificate`), and whether the running SFU opens the capture tap (`sfuCaptureTap`). Without a `capture.conf` a release leaves the worker as the last run left it.

A worker that starts while the API is away waits for it, however long that takes, and opens admission within seconds of its return. A worker that already runs keeps its captures through an outage of up to 90 s, then exits, is started again and waits the same way. systemd never gives up on it: its unit has no start limit, and only exit 78 keeps it down.

The worker container runs at `OOMScoreAdjust=1000`, with `MemoryHigh` at nine tenths of `MemoryMax` and `GOMEMLIMIT` below both (`features/media/sfu/internal/config/node.json`), so when the node runs short of memory the kernel throttles and then kills the worker, never the SFU beside it. When both want the CPU, the worker gets a tenth of the SFU's share (`CPUWeight`), and never more than its cap in the same table. A killed worker loses at most the bundle it had open: bundles close every 10 s (15 s at most), an upload lands whole or not at all, and every committed bundle stays intact (`TestSIGKILLMidRecordingKeepsEveryCommittedBundle`). The restarted worker takes its captures over within seconds. If it does not come back, the leases lapse within 90 s and the fleet takes the captures.

On a rollback the release first switches off every worker that is newer than the API that returns, and leaves its unit off the node ([Promote](managed-release.md#promote)). The fleet records from then on, until a deploy installs a worker again.

There are two ways back to the fleet by hand:

1. **One node, live, no release.** Revoke the node's worker with the operator role on the application's direct database connection:

   ```sh
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v environment=production -v node=sgp1-a -f apps/api/db/operator/revoke-colocated-capture-worker.sql
   ```

   It prints the revoked row. New captures for the node's Episodes go to the fleet at once, the worker stops at its next request and exits, and a capture it held moves to the fleet when its lease lapses, within 90 s. An API restart or a release never reactivates the row. `apps/api/db/operator/restore-colocated-capture-worker.sql` with the same arguments makes it active again; then restart the worker on the node with `systemctl --user -M chalk-sfu@ restart chalk-recorder-capture`, or let the next release start it.

2. **Every node, by release.** Set `CHALK_SFU_COLOCATED_CAPTURE=false` in the production `api.env` SSM SecureString and ship a managed release (Promote). Workers stop claiming and the fleet takes every new capture; captures already leased finish where they are. The API reads its environment only when a release with a different release ID deploys, so a restart by hand changes nothing.

## Waiting for a recorder

A class is refused a Recording only when 60 already run or wait (`recordingpipeline.MaximumEpisodes`). Below that, the number of recorders does not matter: a class with no free recorder waits. The one that asked first goes first, and a class that lost its recorder keeps its place in front of newer ones.

Nothing gives up on a waiting class while it runs. It has no attempt limit, and its reservation lasts as long as the class may, up to the longest allowed Recording. The class's end gives the place back, and the Recording then fails with `no_recorder_free`, or with `nothing_to_record` when nobody published anything.

The Recording stays `pending` in the API and `starting` in the call while it waits. `recording.started` goes out only when a recorder is capturing.

## Local capture tap

A colocated worker can read media from the SFU over a Unix socket instead of a WebRTC capture subscription. The SFU listens, and `cmd/recorder-capture` captures from the socket, when `SFU_CAPTURE_TAP_PATH` is set; it is off by default and in every deployed environment. It copies each decrypted ingress packet before subscription translation, strips RED to the primary Opus block, and writes it as a length-prefixed frame (`features/media/sfu/protocol/capture_tap*.go`). Microphone frames carry the publisher's RFC 6464 byte, and `LocalTapPeer` (`apps/api/internal/recorderworker/capture_local_tap*.go`) rebuilds it as a header extension, so a `recording_bundle.v3` capture stores the same audio levels it stores from WebRTC.

The capture-gap contract on SFU death:

- **Acknowledged frames are never lost.** The SFU writes media straight to the kernel socket before `EnqueueMedia` returns, or drops it and counts the drop. Every frame the tap accepted is in the socket buffer when the SFU dies and reaches the recorder.
- **Media sits where it arrived.** Every media frame carries the SFU's receive time, and the recorder places the packet by it, whenever it reads the packet. A stamp of zero, in the future or more than 10 seconds old is replaced by the time the frame reached the recorder and logged as `recording.capture_tap_arrival_invalid`. The SFU also keeps a stream's RTP clock running through a mute, because a browser stops it, and the recorder corrects a sender whose clock stood still without one.
- **A track that plays too late moves back.** No packet arrives before it was sent. So when a track plays more than 250 ms after its packets arrive, on either transport, it sits too late: its first packets were held up, a queue on the sender's uplink drained, or the sender's clock jumped. A camera or a screen moves back at once. A microphone moves back only in its pauses, by leaving out quiet packets after the first 200 ms of a pause, so no word is lost and no two sounds overlap. Somebody who never pauses, or whose client sends no audio level, stays late. The log says `recording.capture_track_ahead` once for each track, and `recording.capture_finished` counts them in `tracks_ahead`.
- **A silent track never ends a capture that heard anything.** On either transport, a planned track that sends nothing is waited for as long as it stays in the plan, and recorded from its first packet. While every planned track is silent the Recording has not started: its clock and its counted time begin with the first packet, or when the last silent track leaves the plan. The log says `recording.capture_track_pending` after 10 seconds and then once a minute, with the seconds in `waited_s`. If the capture has received no media at all since it connected and a microphone is planned, the connection itself may be dead, so the attempt ends and the next one connects anew. It waits 30 seconds for that in the first attempt, then 1, 2, 4 and 8 minutes, and 10 minutes in each later one. Silent cameras and screens never cause that. A broken connection still ends the attempt, through the peer's own error.
- **No track waits for another.** A planned track is read as soon as it is announced, so a camera that never starts costs nobody's sound. The unread queue holds 1,024 packets a track and 6 MiB a class, and covers a slow bundle upload or plan request. Packets lost beyond it are counted in `recording.capture_tap_lost_packets` and stay missing in the stored sequence, which the decoder reports as a `packet_loss` gap.
- **The tail drains before the gap.** When the socket ends, `LocalTapPeer` holds every track's EOF until each frame it queued has been handed to the bundle writer, because the capture attempt stops at the first EOF it sees. Only socket death ends a track's reads.
- **The outage is a terminal gap.** The first EOF ends the attempt with the same `terminal_read` gap a failed WebRTC peer produces, from the last captured frame to the time the attempt saw the EOF. Packets that died inside the SFU before reaching the tap are inside that gap. Loss while the socket lives shows up as sequence gaps that `LocalTapPeer.Stats` checks against the SFU's own drop count.

In tap mode the attempt uses `TapCoordinator` (`apps/api/internal/recordercapture/tap_coordinator.go`) instead of the signaling coordinator. It applies the same plans, lease and deadline but creates no capture connection and sends no SDP: each plan becomes one track selection on the socket. The stream rules that make that safe:

- **Announce before media, end after it.** The SFU writes a stream's `TrackBegin` before the stream joins its publication's forwarding set, and `TrackEnd` only after the stream's last media frame, so a tap attached to a live Episode loses no frame to an unknown stream.
- **Selections are chunked.** A start or release that does not fit one 1,543-byte frame goes out as several frames for the same tap, which the SFU applies in order.
- **A publisher leaving is not an outage.** Its `TrackEnd` leaves the track idle, as a WebRTC track goes quiet, and the track rebinds when the publication returns. A plan that drops or replaces a track releases it on the SFU.
- **Backpressure is explicit.** A frame the SFU writer refuses is counted into the next frame's `DroppedSinceLast`, so every live gap is reported.

To turn the tap on for a colocated node, add `CAPTURE_TAP=on` to the node's `capture.conf` and run `infrastructure/sfu/deploy`. The deploy creates `~/.local/state/chalk-tap` for the `chalk-sfu` user, mode `0700` and owned by the containers' user `65532`, mounts it at `/run/chalk-tap` in both units and sets `SFU_CAPTURE_TAP_PATH=/run/chalk-tap/capture.sock` for both. The directory permissions are the trust boundary; the protocol has no grant of its own. Remove the line and deploy again to go back to WebRTC capture. A release run keeps the tap on exactly when the worker on the node still reads it.

## Recording preparation

Preparation is a revisioned intent on a Space. A newer revision fences stale
reschedules and cancels, and retries of one command are idempotent. It creates no
Episode and captures nothing. Readiness is an observation of fresh, unoccupied
capacity, not a reservation. A real Recording consumes the intent atomically, and
cancelling never stops a running Recording.

## Transcript language

The tenant policy `transcript_language` is `auto` or a Whisper primary language
code such as `en`, `ur` or `ar`. A Space can override it, and `null` inherits.
At admission an explicit request `language` wins over the Space, then the tenant.
The resolved mode is stored on the transcript and every chunk job, so retries and
claims never re-read current settings.

Fixed and Auto modes both use `microsoft/mai-transcribe-2.5` through OpenRouter.
A fixed language is sent as a hint when Microsoft documents that code for MAI.
Other accepted Chalk codes, such as Amharic (`am`) and Welsh (`cy`), use MAI's
automatic detection with no guarantee of language coverage. Urdu (`ur`) is
supported, but may come back in Devanagari; the adapter converts those tokens to
Urdu script for fixed Urdu and Auto. No request falls back to Whisper.

## Submitted audio and cost

When binary bundles are on (`CHALK_RECORDING_BUNDLE_V2_ENABLED`), capture
workers that report `supports_audio_levels` write `recording_bundle.v3`, which
keeps each Opus packet's RFC 6464 audio level. Older capture workers write v2,
and with binary bundles off every capture writes JSON v1. Every reader accepts
all three.

The API prepares transcription itself. Each replica runs
`CHALK_TRANSCRIPTION_PREPARATION_WORKERS` workers (default 2, at most 4) that lease
only `transcription` jobs, so render workers never take them and the fleet never
boots a machine for them. A worker streams one bundle at a time, decrypts it
with the capture key the API unwraps for it, and copies each microphone's speech
packets, with 150 ms of context, into Ogg Opus batches of at most 60 seconds of
audio and five minutes of Recording time. A packet at or above -45 dBov is
speech. v1 and v2 bundles have no levels, so there the sender's Opus DTX
decides: a browser stops sending a silent microphone apart from a comfort-noise
refresh every 420 ms, so a packet is speech only when it directly continues the
one before it, and DTX refreshes and digitally silent packets are not. A
microphone whose levels were all quiet is copied whole, since a quiet level
alone does not prove digital silence. Each batch is
one manifest chunk (`audio/ogg`, codec `opus`) whose `CHALK_SOURCE_SPANS` Ogg
tag maps packed audio time back to time after the chunk's start. Setting the
worker count to 0 stops that replica claiming; nothing falls back to the render
fleet, so stopping preparation everywhere is a release rollback. Sources
committed as FLAC by earlier releases stay valid.

The dispatcher submits each batch unchanged in one request and maps the returned
timestamps back through the span tag. Cost follows the speech submitted, not
the Episode duration or the untrimmed tracks. The transcript document records
the sum of OpenRouter's `usage.cost` in USD.

A loudness level can't tell talking from a fan or a street, so noise is
submitted and paid for too. To see what sending only talking would save, the
dispatcher runs Silero VAD over each Ogg batch after its transcript is stored
and logs `speech_shadow`: the time submitted, the time each rule would keep, and
how many of MAI's words fall outside it. Silero misses most of a melodic Quran
recitation, so every rule also keeps any note held for 160 ms at the pitch of a
voice. On 1 January 2027 that rule (`15_note80`) kept 55% of the sound and lost
0.24% of the words, mostly Arabic, so the other rules are looser: `05` and
`note60` lower a threshold, `loud15` and `loud25` keep sound within 15 or 25 dB
of the batch's talking, and `wide` keeps a second around it all. For the words
`15_note80` loses, the log says when they are, how much they sound like talking,
their pitch and their level. The log holds no words, nothing submitted changes,
and a failed measurement only logs `speech_shadow_failed`.

One in twenty batches that MAI heard as English also goes to Cohere Transcribe 2
Nano, at under a third of MAI's price, with the same no-storage routing.
`model_trial` logs how many words differ from MAI's. The transcript stays MAI's.

## Boot check

`scripts/recorder/boot-check.py` is the release pipeline's isolated cold-boot
diagnostic for a candidate recorder image. It creates a separately tagged node
that cannot take live work, writes no pins, demand or fleet settings, and
collects guest evidence over short-lived presigned uploads, so no AWS credential
or identity key reaches the guest.

- PASS needs the candidate manifest, a matching issuer certificate, verified
  CA, identity and serial, and confirmed scoped cleanup. Registration alone is
  FAIL. A failed or interrupted attempt cannot be repaired into a passing receipt.
- A detached watchdog owns cleanup even if the caller exits. The default budget is
  eight minutes, below the release hook's ten-minute timeout. Never extend a
  release qualification past its caller timeout.
- On a cleanup failure, recover the exact owned IDs from the receipt's private
  evidence directory and `ledger.jsonl`. Never scan or delete shared production
  tags.

Only one release owner may publish recorder configuration, because SSM has no
atomic compare-and-swap. Publication rechecks the planned version immediately
before it writes and verifies the readback. On a failed deploy the Scheduler
stays disabled.

## Dispatcher binding during managed releases

The API authenticates each dispatcher request with an HMAC over the body, path,
release, environment, role, audience and tracing context. It checks the signature
window and consumes the nonce once. The release must equal the loaded API
component release (`CHALK_API_VERSION`), so an old or unapproved release stays
unauthorized.

`scripts/deploy/deploy-managed-release.mjs` moves the dispatcher binding forward
after the host controller proves a healthy deploy. For a changed API component it
needs a clean drift plan and a version-pinned source ZIP whose bytes
match the recorded SHA-256. It then allows only the Lambda release, configuration
digest, artifact location and matching tags to change, and requires a zero-drift
plan and a Lambda health, code digest and release readback afterwards.

The release fails if binding or verification fails, even when the host deploy
worked. Keep an existing scheduler pause until both pass, and never enable the
scheduler by hand before then. A failed Lambda apply can leave the log-group tag
ahead of the bound release: restore it to the bound release before retrying.
Requests running during a release can briefly get 401, and fenced retries
reconcile them. Dry runs report the selected ZIP digest and version but copy and
apply nothing. Production configuration is mandatory, and other environments use
their own scoped configuration, with no production fallback.
