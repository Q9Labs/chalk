# How Chalk survives bad networks

Chalk treats a bad network as a normal condition, not an error. The whole stack follows one priority order: **keep audio, then keep the person in the call, then keep video sharp.** Every layer below gives up video quality before it gives up audio, and gives up video entirely before it drops a Participant.

This page walks the full vertical slice (SDK, API, Sync, Chalk SFU) at five levels of defense. Every number is the code's default at the time of writing; the linked file is the source of truth if they ever disagree.

## The picture

```mermaid
flowchart LR
  subgraph Client["Browser / mobile (TypeScript SDK)"]
    SDK["SpaceClient<br/>lifecycle + media client"]
  end
  subgraph Edge
    CF["Cloudflare Tunnel"]
    TURN["Cloudflare TURN<br/>(relay only)"]
  end
  subgraph App["Application tier"]
    API["API (Go)<br/>signalling proxy, leases,<br/>placement, presence sweep"]
    SYNC["Sync (Elixir)<br/>WebSocket, presence"]
    PG[("Postgres<br/>durable authority")]
  end
  SFU["Chalk SFU (Go + Pion)<br/>per-subscriber congestion control"]

  SDK -- "WSS (Sync)" --> CF --> SYNC
  SDK -- "HTTPS signal" --> API
  API -- "mTLS :8443<br/>control + 5 s lease renewals" --> SFU
  SDK == "media: UDP :50000<br/>or ICE-TCP :50000 / :443" ==> SFU
  SDK -. "TURN when direct fails" .-> TURN -.-> SFU
  API --- PG
  SYNC --- PG
  API -- "mints 12 h TURN creds" --> TURN
```

Two channels can fail independently, and Chalk recovers them separately:

- **Sync** (WebSocket) carries presence, chat, hand raises and the authoritative "who is on, who is muted" state.
- **Media** (WebRTC to the Chalk SFU) carries audio and video. The browser never talks to the SFU's control port; the API proxies every signalling call.

## Level 1: get a path at all

A network that blocks UDP, or only allows 443, still has to reach the SFU.

1. **Direct UDP.** The SFU is ICE-lite on one UDP socket, port 50000 ([node.json](../features/media/sfu/internal/config/node.json), [peerfactory.go:95-103](../features/media/sfu/internal/media/peerfactory.go)).
2. **ICE-TCP on 50000 and 443.** For networks that drop UDP, the same node listens for media over TCP on both ports ([sfu.env.in](../infrastructure/sfu/sfu.env.in)). Tested in [icetcp_test.go](../features/media/sfu/tests/icetcp_test.go), including a peer that can reach only one of the two TCP listeners.
3. **Cloudflare TURN.** The API mints 12-hour credentials, caches them for an hour, and falls back to STUN-only if Cloudflare is slow or down rather than failing the join ([turn.go](../apps/api/internal/adapters/cloudflare/turn/turn.go), [adapter.go:110-125](../apps/api/internal/adapters/chalksfu/adapter.go)). The client gets them inside its access grant and bootstrap; there is no mid-call refresh, which is fine because 12 hours outlives any class.

The SDK uses the browser's default ICE policy (`all`), so it tries every candidate and picks whatever connects; it never forces relay.

## Level 2: bend to the bandwidth

This is where most of the engineering lives. Bandwidth is managed at four points, each with its own job.

**The publisher's uplink.** Cameras send two simulcast layers: `h` (720p, up to 900 kbps) and `l` (360p, up to 350 kbps) ([local-transceiver.ts](../sdks/typescript/client/src/media/local-transceiver.ts)). A camera that cannot simulcast (iPhone, iPad, older Firefox) sends one stream under the same 900 kbps limit. `CameraUplinkPolicy` reads the browser's own `availableOutgoingBitrate` every second and, when the uplink is squeezed into the 0.7 to 1 Mbps band for five seconds, pauses `l` so `h` stays usable, and turns it back on once the estimate holds at 1.2 Mbps; below 600 kbps it keeps `l` because Chromium will not send a 720p layer that thin ([camera-uplink.ts](../sdks/typescript/client/src/media/camera-uplink.ts)). `degradationPreference` is `maintain-framerate`. Screen share is one stream with no simulcast, captured at 1440p at most and capped at 1.2 Mbps and 15 fps ([local-transceiver.ts](../sdks/typescript/client/src/media/local-transceiver.ts)), and its track carries `contentHint = "detail"`, so on a thin link the browser drops frame rate before resolution and slide text stays readable ([media-devices.ts](../sdks/typescript/client/src/connection/media-devices.ts)).

**Each subscriber's downlink, in the SFU.** This is the core. The SFU runs its own Google-Congestion-Control-style estimator per subscriber, not Pion's, because Pion's allocates per packet and climbs without bound when idle ([estimator.go](../features/media/sfu/internal/media/estimator.go)). It watches the one-way delay trend for a growing queue and the loss rate for a full one, cuts 15% on overuse and climbs about 8% per second when clear, starting at 1 Mbps.

The estimate feeds the **allocator**, which runs every 100 ms ([allocator.go](../features/media/sfu/internal/media/allocator.go)):

- Audio and repairs are paid for first. Then screen share, then cameras, most recent speaker first.
- Quality drops at once when the estimate falls, and rises one layer at a time after a hold that backs off from 2 s to 16 s if it keeps failing.
- A tile pauses only when even the `l` layer has not fit for a second _and_ the path is actually losing packets. Resuming needs the layer to fit with 15% margin for 3 s. Before raising, the SFU sends padding probes to prove the bandwidth exists.
- New pulls always start on `l` ([subscription.go:117](../features/media/sfu/internal/media/subscription.go)), because pushing an unprobed top layer into a link of unknown size is the most likely moment for a freeze. The picture sharpens within seconds.

The **pacer** sends each subscriber's packets in strict class order: audio, then repairs, then video, then probes ([transport.go:14-24](../features/media/sfu/internal/media/transport.go)). Audio is never queued behind video in the SFU, but in the subscriber's router or cell tower it waits in the same drop-tail queue as everything else, so the SFU must not send faster than the link drains. The pace never floors above 80 kbps. A first probe asks for everything the allocator needs, so a link with room proves it at once, but once a probe fails the next ones climb at most 1.5 times the current estimate until one proves the whole ask, so a thin link's queue overflows by little and probes may come every 2 s. A probe's own loss never counts as the path's: on a 300 kbps link that loss "ending" used to clear the probe backoff, and the SFU padded the link at twice its rate with probe after probe. When the SFU's queue overflows it drops video, which NACK then repairs.

**The whole Episode.** Each Episode has a packets-per-second ceiling so one big class cannot starve a node. When the prediction exceeds it, the Episode plan moves cameras to `l`, then pauses them, least recent speaker first ([episode.go:14-31](../features/media/sfu/internal/media/episode.go)). Microphones, camera uplinks and screen share are mandatory: admission refuses a join whose mandatory media would not fit rather than admitting it and degrading everyone.

**The viewer's screen.** Video is pulled only for tiles that are visible. React reports visibility and pixel size per tile; an off-screen tile keeps its stream for 5 s and a hidden page for 15 s before it is dropped, and audio is always pulled ([video-tile-visibility.ts](../sdks/typescript/client/src/media/video-tile-visibility.ts)). This is the cheapest bandwidth saving in the system. A join also holds remote video until its own tracks publish: it pulls the room's audio while Sync decides what it may send, but on a 2G link the other cameras would fill the downlink before the SFU's first congestion pause, starve the publish's signalling and consent checks, and push the join past its media deadlines ([client.ts](../sdks/typescript/client/src/media/client.ts), [#1980](https://github.com/Q9Labs/chalk/issues/1980)). Each SFU signalling request gets 20 s ([transport.ts](../sdks/typescript/client/src/media/transport.ts)): on 2G a publish request can sit in TCP retransmission back-off for 10 to 19 s and still complete, and a deadline shorter than that failed the join instead.

**Don't mistake a sick server for a sick network.** The SFU's nodes are shared-vCPU Droplets. When the control loop runs late or CPU steal passes 5%, the node raises `hostPressure` and freezes all drop/pause/raise decisions for up to 10 s ([pressure.go](../features/media/sfu/internal/media/pressure.go)), so a noisy neighbour doesn't cause a wave of paused tiles. A host guard also closes admission to new Episodes while live ones continue.

## Level 3: repair what was lost

- **Video NACK/RTX.** The SFU asks publishers for lost packets itself (up to 64 pending per layer), once per round trip but at least 60 ms apart, for three round trips and at least 350 ms, which is as long as a browser keeps sent packets to resend. It measures the round trip from the receiver reports of that peer's own downlink. It resends to subscribers from a shared one-second history ([nack.go](../features/media/sfu/internal/media/nack.go), [layers.go](../features/media/sfu/internal/media/layers.go)). Repairs are capped at 25% of proven bandwidth, so repair traffic can't itself cause congestion.
- **Keyframes.** A gap longer than NACK can cover is repaired with a keyframe, requested at most once per 500 ms or two round trips per layer ([tracks.go:24](../features/media/sfu/internal/media/tracks.go)). Layer switches wait for a keyframe of the new layer, and sequence numbers, timestamps and VP8 picture IDs are rewritten so the viewer sees one continuous stream.
- **Audio.** Opus is negotiated with in-band FEC inside RED (RFC 2198, [red.go](../features/media/sfu/internal/media/red.go)), and a microphone's Opus also with DTX and a 28 kbps average (`useinbandfec=1;usedtx=1;maxaveragebitrate=28000`). A browser configures its encoder from the answer, not its own offer, so the SFU writes these parameters into a microphone's answer and puts RED first in every audio answer. Shared tab audio keeps the browser's own parameters, so music is not held to a voice's bitrate. With RED the browser sends each frame again in the next packet, so a single lost packet costs no audio. In loopback calls a synthetic voice with RED went from 78 to 55 kbps on the wire in Chromium 151 (from 74 to 31 kbps in Firefox 153, which offers no RED), and in Chromium, Firefox and WebKit a microphone nobody spoke into dropped from 50 packets a second to about 5, with no wait between packets longer than 450 ms. That keeps every silence check above DTX: the SFU calls a layer idle after 1 s without RTP, the SDK's receive stall needs 7 s, and `audio.not_heard` needs 5 s. A subscriber that negotiated RED gets it whole; any other, like the recorder, gets the primary Opus frame. Audio has no retransmission; it relies on RED, FEC and on never being queued.

## Level 4: recover from drops

Drops are handled at three timescales, and a network change does not wait for any of them.

| Gap                                                                      | What happens                                                                                                                                                                                        | Where                                                                                                                                                                |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The device moves to another network                                      | In-place ICE restart once the browser's `online` or connection-type events settle for 300 ms, even while the old path still looks connected                                                         | [network-change.ts](../sdks/typescript/client/src/media/network-change.ts), [ice-restart.ts](../sdks/typescript/client/src/media/ice-restart.ts)                     |
| ICE `disconnected` for 2 s                                               | In-place ICE restart on the same session. It fails once ICE stops moving for 8 s, or three retransmission timeouts of the measured signalling round trip on a slower link, and never runs past 30 s | [client.ts](../sdks/typescript/client/src/media/client.ts), [sfu-limits.ts](../sdks/typescript/client/src/media/sfu-limits.ts)                                       |
| ICE restart fails, signalling fails, or a track receives nothing for 7 s | Re-pull the track (backoff 750 ms to 15 s, up to 6 tries), then replace the whole media session with a new generation and PeerConnection                                                            | [connection-replacement.ts](../sdks/typescript/client/src/media/connection-replacement.ts), [receive-stall.ts](../sdks/typescript/client/src/media/receive-stall.ts) |
| Sync socket dies                                                         | Reconnect with jittered backoff (250 ms doubling to 5 s), then resume by replaying missed events (up to 2048 events / 2 MiB) or a fresh snapshot                                                    | [v1-client.ts](../sdks/typescript/client/src/sync/v1-client.ts), [recovery_reader.ex](../apps/sync/lib/chalk_sync/stateholder/postgres/recovery_reader.ex)           |

A phone or tablet that locks stops answering ICE, and the SFU closes its media session about 20 s later (ICE timeouts of 5 s and 15 s, [peerfactory.go](../features/media/sfu/internal/media/peerfactory.go)). So a page that comes back after at least 15 s hidden, with its connection not up, skips the in-place ICE restart and replaces its media session at once on the seat it still holds ([hidden-page-resume.ts](../sdks/typescript/client/src/media/hidden-page-resume.ts)).

A native app that goes to the background during a call keeps its Sync and whiteboard sockets open. The app keeps running then (iOS through its audio and VoIP background modes, Android through its call service) and its media stays up, so closing Sync would only cost a reconnect on every app switch, lose the Focus report that the app left the foreground, and let the presence lease lapse while the person is still listening ([native-call-sync-lifecycle.ts](../sdks/typescript/react-native/src/space-client/native-call-sync-lifecycle.ts)). Android pauses JavaScript timers in the background, so an Android app sends no Sync pings there: a short app switch keeps the socket, and after about 100 s Sync closes it for missed heartbeats and the lease lapses as it did before. Outside a call the app closes Sync in the background.

Two clocks decide when a drop becomes a departure, and they are deliberately different:

- **The client's Sync recovery clock is 125 s** (`SEAT_HOLD_MS`, [recovery-plan.ts](../sdks/typescript/client/src/connection/recovery-plan.ts)), counted from when recovery starts. After that it ends the call only if media is gone too, and then shows "Connection lost" with a Rejoin button. While media is live the call stays up: people go on hearing and seeing each other, chat and host controls wait, and the client keeps trying with at most 15 s between tries (`BACKGROUND_RETRY_MAX_MS`). The same holds when the API cannot renew an access grant that ran out. Media that drops during such an outage has its own 60 s to come back before the call ends. The SFU sets the outer limit, because it stops forwarding 10 minutes after the last word from the API. A removal, the end of the Episode and refused access still end the call at once. A media-only recovery never gives up; after 60 s (`MEDIA_RECOVERY_TIMEOUT_MS`) it says it is reconnecting in the background.
- **The server's seat clock is about 120 s.** Every other Sync ping (pings come every 20 s) renews a Postgres presence lease to now + 120 s, so the seat outlives the last ping by 100 to 120 s ([presence.ex](../apps/sync/lib/chalk_sync/stateholder/postgres/presence.ex), [presence_renewal.ex](../apps/sync/lib/chalk_sync/transport/socket/presence_renewal.ex)). A renewal the database cannot take is retried on the open socket, which closes only after 90 s without one. The API sweeps expired leases and issues the same `participant_leave` a Leave button would ([participant_presence.go](../apps/api/internal/adapters/postgres/participant_presence.go)). After a Sync database blip the sweep ignores leases for 120 s, so a server hiccup can't empty a room.

Sync replaces a socket whose pings go unanswered for 10 to 15 s, because one connection can go silent while the network and the media are fine ([link-watch.ts](../sdks/typescript/client/src/sync/link-watch.ts)). It notices at once when the browser closes the socket, as it does when the phone moves to another network. Recovery starts after the last ping that renewed the lease, so the client gives up only once the seat is gone, and nobody needs Rejoin while their seat is held. Sync that comes back while the seat is held takes the student straight back into the call. If the seat expired first, the client tells "you were disconnected" apart from "you left" by its own state, not the event. This flow is model-checked in [docs/statecharts/3-network-drops](statecharts/3-network-drops/README.md).

Intent survives drops too. A mute is an "owed off" that is retried (1 s to 30 s backoff) until Sync confirms it, across any number of reconnects ([media-controller.ts:50-62](../sdks/typescript/client/src/space-client/media-controller.ts)); a reconnect never turns a muted mic back on. After a drop too long to prove short, the microphone and camera stay on only if media stayed live on a page that kept running ([held-media.ts](../sdks/typescript/client/src/media/held-media.ts)). A grant renewed after an outage replaces the media connection, and that swap does not count as a loss. Chat messages, reactions and hand raises sent while reconnecting are queued and sent on return ([offline-actions.ts](../sdks/typescript/client/src/space-client/offline-actions.ts)).

**On the server side**, a slow Sync socket can't grow memory: each socket's outbound queue is capped at 256 events, 1 MiB or 5 s age, and overflow closes the socket with "delivery recovery required" so the client resumes cleanly ([outbound_queue.ex](../apps/sync/lib/chalk_sync/transport/outbound_queue.ex)). The API retries SFU calls on 502/503/504 or transport errors up to three times with the same `operationId`, so a retry can never double-apply ([adapter.go](../apps/api/internal/adapters/chalksfu/adapter.go)).

**If the control plane itself goes away**, calls keep running. The SFU forwards a source only under a 60 s lease, which the API renews every 5 s from Postgres ([source_leases.go](../apps/api/internal/providerbridge/source_leases.go)). After each complete renewal pass the API tells every node so. While passes arrive, a source they no longer renew has lost its permission and stops within the lease. When no pass arrives for 15 s, the API or its database is down and nobody has decided anything, so the node keeps the open sources going for up to 10 minutes after the last pass (`SFU_CONTROL_SILENCE_HOLD`, [silence.go](../features/media/sfu/internal/media/silence.go)). The cost is that a person removed during such an outage can go on that long if their client was modified to ignore the removal. **If an SFU node dies**, the API detects silence within about 3 s, reserves the whole Episode on another node, bumps the binding generation, and clients rejoin with fresh sessions. There is no seamless PeerConnection migration, so everyone in the call reconnects.

## Level 5: tell the user, and tell us

**The user sees honest states, not frozen frames.**

- A drop under 2 s is hidden entirely. Longer ones show "Reconnecting", then "Still reconnecting…" after 20 s, then "Back in the call" for 3 s on return ([ConnectionStatus.tsx](../sdks/typescript/react/src/components/connection-status/ConnectionStatus.tsx)).
- A tile the SFU paused for congestion shows "Video paused for network" instead of a frozen picture. The SDK polls subscription state every 2 s while paused ([subscription-delivery.ts](../sdks/typescript/client/src/media/subscription-delivery.ts)).
- The header shows link quality from 1 s `getStats()` samples in 10 s windows: weak at 5% loss or 400 ms RTT, poor at 15% or 800 ms, with hysteresis so it doesn't flicker ([link-quality.ts](../sdks/typescript/client/src/media/link-quality.ts)). Frozen remote video never lowers it, because the rating describes this person's own link and everyone sees it.
- A still screen share sends nothing, so it counts as stalled only after 15 s, and only once the SFU says its source is still sending. While other media arrives, a silent share is re-pulled but never rebuilds the connection ([receive-stall.ts](../sdks/typescript/client/src/media/receive-stall.ts)).
- A tile shows "is reconnecting…" only when Sync lost the person and no packets arrive from them, so a Sync drop alone never dims someone you can still hear ([space-selectors.ts](../sdks/typescript/react/src/selectors/space-selectors.ts)).
- Audio blocked by autoplay rules shows a sticky "Sound is off" toast with a "Turn sound on" button.

**We see it in telemetry.** The SDK sends call-stats windows (loss, RTT, jitter, freezes, paused vs hidden videos) to the API ([stats.go](../apps/api/internal/sdktelemetry/stats.go)). Alerts fire on SFU overflow, readiness, TURN mint failures, retirement debt, and on two or more Participants in one Episode reporting stuck audio within 10 minutes. One report usually means one person's Wi-Fi; several mean us ([sfu-runbook.md](../infrastructure/observability/production-alerts/sfu-runbook.md)).

## What's proven

The SFU's [constrained_link_test.go](../features/media/sfu/tests/constrained_link_test.go) runs real Pion peers through a user-space netem link and asserts: bandwidth cut to 700 kbps moves the camera to `l` within 2.5 s with no audio gap over 250 ms; 2% loss changes nothing; 10% loss keeps media flowing; a 2 s blackout costs no more than the blackout itself; and the best layer comes back within 12 s. [no_twcc_test.go](../features/media/sfu/tests/no_twcc_test.go) covers clients that only send REMB, and [icetcp_test.go](../features/media/sfu/tests/icetcp_test.go) covers UDP-blocked networks. Live soaks on staging run classes on a real node.

Above the SFU, the [bad-network harness](../scripts/prod-proof/bad-network.mjs) measures the whole stack from real browsers. Two SDK clients in one browser engine (Chromium by default; `--browser firefox` or `--browser webkit` for the others) join a call through the real API, Sync and Chalk SFU (the throwaway Nightly stack, built from the checkout). The second browser runs in its own network namespace behind [netlab.py](../scripts/prod-proof/netlab.py), a user-space netem: its two uplinks ("wifi" and "cell") are TUN pairs that the script shapes with seeded loss, Gilbert-Elliott bursts, a rate cap with a drop-tail queue, delay and jitter, a blackout, blocked UDP, or a switch to the other uplink with a new address. User space, because the Linux hosts we run on (Instabox) have no `sch_netem`, and seeded, so two builds measured at the same `--repeat` see the same loss pattern. Both pages sample `getStats` every 100 ms, and each scenario writes a JSON scorecard per direction: audio concealment, longest audio gap, video freezes, time on and back to the top layer, ICE restarts, new peer connections, join to first audio, the join's stage split, and the packets the link really dropped.

```sh
box run --size 4x8 -- 'scripts/prod-proof/bad-network-host --scenarios all --repeat 3'
```

`bad-network-host` builds and boots the stack on a fresh Linux machine with sudo (Instabox or a CI runner) and reuses it while the API, Sync and SFU sources are unchanged; the SDK is bundled from source on every run. `--scenarios` takes any of `clean`, `loss-2`, `loss-10`, `burst`, `cap-700`, `cap-300`, `rtt-300`, `far-sfu`, `udp-blocked`, `blackout-2s`, `switch` and `dead-zone-90s` ([bad-network-scenarios.mjs](../scripts/prod-proof/bad-network-scenarios.mjs) says what each does). A steady scenario holds its shape from before the join for 30 s, then clears it; an event hits a call that settled for 10 s on a clean link, and is scored over at least 10 s.

Master at b2ead77 (the `switch` row with the network-change restart at e0116a77, the two cap rows with the probe and NACK fixes, four repetitions on an 8x16, the `loss-10` and `burst` concealment with RED, six on an 8x16), three repetitions each on an Instabox 4x8, "down" being what the shaped browser receives (medians, worst run in brackets):

| Scenario                  | Join to first audio | Audio concealed                  | Longest audio gap | Video on top layer | Top layer back after |
| ------------------------- | ------------------- | -------------------------------- | ----------------- | ------------------ | -------------------- |
| clean                     | 253 ms              | 0%                               | 103 ms            | 94%                | 0 s                  |
| loss-2                    | 455 ms              | 1.8% (2.9)                       | 104 ms            | 83%                | 0.1 s                |
| loss-10                   | 465 ms (659)        | 0.9% (1.4) with RED, 9.3% before | 103 ms            | 3%                 | 5.3 s (12)           |
| burst (5% in bursts of 4) | 755 ms (1273)       | 2.3% (3.0) with RED, 5.2% before | 201 ms            | 43%                | 0 s (12.2)           |
| cap-700                   | 556 ms              | 0.9% (1.0)                       | 113 ms (202)      | 0%, paused         | 6.9 s (7.4)          |
| cap-300                   | 1081 ms (1149)      | 4.2% (4.9)                       | 202 ms            | 0%, paused         | 10.2 s (13.6)        |
| rtt-300                   | 5344 ms (5411)      | 0%                               | 201 ms            | 97%                | 0 s                  |
| udp-blocked (ICE-TCP)     | 448 ms              | 0%                               | 109 ms            | 90%                | 0.1 s                |
| blackout-2s               | 251 ms              | 20% of the 10 s window           | 2012 ms           | 63%                | 0.2 s                |
| switch                    | 250 ms              | 17.4% of the 10 s window (23.4)  | 1714 ms (2319)    | 75%                | 2 s (2.6)            |

`dead-zone-90s` moves the browser to a network that carries nothing for 90 s, inside the 120 s the server holds the seat, and watches 60 s after the network comes back. On master at 53c7de6 all five runs failed with "Connection lost" and Rejoin 63 s into the dead zone (`sync_recovery_exhausted`). With the 125 s Sync recovery none of six failed, and in the three runs watched for 60 s the call came back on its own 48 s after the network did (audio back at 48.0 to 48.2 s). Connections opened during the dead zone sit in TCP back-off, and an 8 s SFU signalling deadline aborted each one before it could finish. With the 20 s deadline the guest hears the room again 2.8 to 2.9 s after the network returns (two runs, Chromium), against 48 s with 8 s on the same build. A 45 s dead zone comes back in 0.6 s on both.

Run to run, the audio numbers repeat within about a point of concealment and one 100 ms sample of gap; freezes and top-layer share vary more. A scenario takes 1 to 3 minutes and the stack about 2 to 3 minutes to build and boot.

The short suite folds the faults into four 20 s mixes and runs them side by side on the one stack, each in its own netlab (`--lab` gives every lab its own namespace and addresses) and its own Space:

```sh
box run --size 8x16 -- 'scripts/prod-proof/bad-network-host --scenarios mix --parallel 4'
```

On an Instabox 8x16 the four mixes take 55 s side by side against 182 s one after another, and the numbers agree within the run-to-run spread. Eight at once (`--parallel 8`, 16 browsers) pushes the load to about 20 and skews them: the clean control fell from 94% to 43% on the top layer and joined in 778 ms, so keep to about one run per two cores. Master at 5998afa, three repetitions of the mixes at `--parallel 4` (234 s), medians with the range in brackets:

| Mix                                                            | Join to first audio | Audio concealed         | Longest audio gap | Link dropped down |
| -------------------------------------------------------------- | ------------------- | ----------------------- | ----------------- | ----------------- |
| mix-mobile (300 kbps up, 10 Mbps down, 300 ms RTT, 3% loss)    | 3394 ms (2954–4047) | 2.6% (2.1–3.0)          | 201 ms (102–249)  | 2.9%              |
| mix-2g (100 kbps, 10% loss in bursts of 4)                     | 4425 ms (4193–4656) | 13.9% (13.2–14.6)       | 15.6 s            | 12.1%             |
| mix-bloat (500 kbps behind a 600 ms queue)                     | 629 ms              | 12.3% (11.6–13.9)       | 202 ms            | 33.3%             |
| mix-roam (2 s blackout, then three Wi-Fi/cell flaps 4 s apart) | 194 ms              | 50% of the 16 s (35–53) | 2318 ms           | 17%               |

On 2G one run in three failed outright at that commit, and the two that finished lost audio for 15.6 s at a stretch; each `mix-roam` flap costs an ICE restart (three per run) and about 2.3 s of audio. The harness is not a PR check yet: with the stack boot, the short suite is about 4 minutes of an 8x16, which fits media PRs and the Nightly rather than every PR.

The same suite runs once a day in each engine ([nightly-cross-engine.yml](../.github/workflows/nightly-cross-engine.yml), two at a time on a GitHub runner) and keeps each engine's scorecards for 14 days. On Linux, Firefox needs an audio server or its AudioContext never starts, so `bad-network-host --browser firefox` starts a PulseAudio null sink first ([null-audio-sink](../scripts/prod-proof/null-audio-sink)). WebKit passes all four mixes.

## Known gaps

- **Firefox cannot join through Chalk SFU in this harness.** The SFU accepts its first tracks push, and the API answers the SDK 503 `media.unavailable` ([#1976](https://github.com/Q9Labs/chalk/issues/1976)). Its nightly job still runs and prints every mix, and flags the failure as a warning that names this issue, but stays green until that is fixed.
- **WebKit still fails about one 2G join in ten.** With remote video held and the 20 s signalling deadline, Chromium joined 16 of 16 `mix-2g` runs and WebKit 29 of 32 (against 5 of 8 and 24 of 32 before). WebKit's publish request can take 15 to 19 s on that link, and the ICE consent checks that lose their answers meanwhile leave the transport disconnected when it returns.
- **A 300 kbps downlink still conceals about 4% of audio, most of it at the join.** The SFU starts every subscriber at 1 Mbps and forwards `l` (650 kbps in that run, before the camera ladder dropped to 900/350 kbps) and its keyframe before the first feedback shows the link is thinner, so the first second or two overflow the link's queue. Once the camera pauses, the link carries the voice and small probes. The price of small probes is a slower return once the link opens up: the top layer comes back about 10 s after a 300 kbps cap lifts, against about 5 s when every probe asked for the whole layer.
- **Join cost grows with round trips.** At 300 ms round trip a join takes 5.3 s to first audio. With only the SFU far away (`far-sfu`, 200 ms round trip to the media port, like the Nightly latency host in sgp1) it takes 2.1 s, and 1.7 s of that is DTLS waiting: the SFU is ICE-lite and lets DTLS start only once Chrome nominates the pair, which Chrome does about a second after the first check succeeds.
- **ICE-TCP answers only on the first interface's address.** Pion's TCP mux files each connection under the local address it arrived on, but registers the agent under the first interface address it gathered, so a node that announces any other address silently never answers ICE-TCP. Production announces the Droplet's primary public address, which is the first; the harness announces the machine's primary address for the same reason.
- **RED only from publishers that offer it.** Chromium and Playwright's WebKit offer it, send it once the answer prefers it, and decode it; Safari itself and Firefox aren't checked. The SFU doesn't add redundancy itself, so a voice from a browser that doesn't offer RED reaches everyone with FEC only.
- **After a long dead zone the guest's own microphone does not come back.** The guest hears the room again within 3 s, but in every `dead-zone-90s` run the other guest still hears nothing from it 60 s later, with the 8 s and the 20 s signalling deadline alike.
- **A Sync database blip extends seat holds.** The sweep ignores leases for 120 s after a blip, so a seat can outlive a client's 125 s recovery, and a student whose media is gone too needs Rejoin while the seat is still held.
- **The direct Sync path** (skipping the Cloudflare Tunnel, roughly 800 ms to 90 ms in one trial) is off by default and nightly-only ([direct-sync-path.md](operators/direct-sync-path.md)).
