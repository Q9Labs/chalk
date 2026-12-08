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

**The publisher's uplink.** Cameras send two simulcast layers: `h` (full size, up to 2.5 Mbps) and `l` (half size, up to 650 kbps) ([local-transceiver.ts:10-12](../sdks/typescript/client/src/media/local-transceiver.ts)). `CameraUplinkPolicy` reads the browser's own `availableOutgoingBitrate` every second and, when the uplink is squeezed into the 1.2 to 1.5 Mbps band for five seconds, pauses `l` so `h` stays usable; below 1 Mbps it keeps `l` because `h` is the one that will collapse ([camera-uplink.ts](../sdks/typescript/client/src/media/camera-uplink.ts)). `degradationPreference` is `maintain-framerate`. Screen share is one stream with no simulcast, and its track carries `contentHint = "detail"`, so on a thin link the browser drops frame rate before resolution and slide text stays readable ([media-devices.ts](../sdks/typescript/client/src/connection/media-devices.ts)).

**Each subscriber's downlink, in the SFU.** This is the core. The SFU runs its own Google-Congestion-Control-style estimator per subscriber, not Pion's, because Pion's allocates per packet and climbs without bound when idle ([estimator.go](../features/media/sfu/internal/media/estimator.go)). It watches the one-way delay trend for a growing queue and the loss rate for a full one, cuts 15% on overuse and climbs about 8% per second when clear, starting at 1 Mbps.

The estimate feeds the **allocator**, which runs every 100 ms ([allocator.go](../features/media/sfu/internal/media/allocator.go)):

- Audio and repairs are paid for first. Then screen share, then cameras, most recent speaker first.
- Quality drops at once when the estimate falls, and rises one layer at a time after a hold that backs off from 2 s to 16 s if it keeps failing.
- A tile pauses only when even the `l` layer has not fit for a second _and_ the path is actually losing packets. Resuming needs the layer to fit with 15% margin for 3 s. Before raising, the SFU sends padding probes to prove the bandwidth exists.
- New pulls always start on `l` ([subscription.go:117](../features/media/sfu/internal/media/subscription.go)), because pushing an unprobed top layer into a link of unknown size is the most likely moment for a freeze. The picture sharpens within seconds.

The **pacer** sends each subscriber's packets in strict class order: audio, then repairs, then video, then probes ([transport.go:14-24](../features/media/sfu/internal/media/transport.go)). Audio is never queued behind video. When the queue overflows it drops video, which NACK then repairs.

**The whole Episode.** Each Episode has a packets-per-second ceiling so one big class cannot starve a node. When the prediction exceeds it, the Episode plan moves cameras to `l`, then pauses them, least recent speaker first ([episode.go:14-31](../features/media/sfu/internal/media/episode.go)). Microphones, camera uplinks and screen share are mandatory: admission refuses a join whose mandatory media would not fit rather than admitting it and degrading everyone.

**The viewer's screen.** Video is pulled only for tiles that are visible. React reports visibility and pixel size per tile; an off-screen tile keeps its stream for 5 s and a hidden page for 15 s before it is dropped, and audio is always pulled ([video-tile-visibility.ts](../sdks/typescript/client/src/media/video-tile-visibility.ts)). This is the cheapest bandwidth saving in the system.

**Don't mistake a sick server for a sick network.** The SFU's nodes are shared-vCPU Droplets. When the control loop runs late or CPU steal passes 5%, the node raises `hostPressure` and freezes all drop/pause/raise decisions for up to 10 s ([pressure.go](../features/media/sfu/internal/media/pressure.go)), so a noisy neighbour doesn't cause a wave of paused tiles. A host guard also closes admission to new Episodes while live ones continue.

## Level 3: repair what was lost

- **Video NACK/RTX.** The SFU asks publishers for lost packets itself (up to 64 pending per layer, 3 tries, 60 ms apart) and resends to subscribers from a shared one-second history ([nack.go](../features/media/sfu/internal/media/nack.go), [layers.go](../features/media/sfu/internal/media/layers.go)). Repairs are capped at 25% of proven bandwidth, so repair traffic can't itself cause congestion.
- **Keyframes.** A gap longer than NACK can cover is repaired with a keyframe, requested at most once per 500 ms per layer ([tracks.go:24](../features/media/sfu/internal/media/tracks.go)). Layer switches wait for a keyframe of the new layer, and sequence numbers, timestamps and VP8 picture IDs are rewritten so the viewer sees one continuous stream.
- **Audio.** Opus is negotiated with in-band FEC (`useinbandfec=1`, [node.go:31](../features/media/sfu/internal/media/node.go)). Audio has no retransmission; it relies on FEC and on never being queued.

## Level 4: recover from drops

Drops are handled at three timescales.

| Gap                                                                      | What happens                                                                                                                                     | Where                                                                                                                                                                |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ICE `disconnected` for 2 s                                               | In-place ICE restart on the same session, 8 s budget                                                                                             | [client.ts](../sdks/typescript/client/src/media/client.ts), [sfu-limits.ts](../sdks/typescript/client/src/media/sfu-limits.ts)                                       |
| ICE restart fails, signalling fails, or a track receives nothing for 7 s | Re-pull the track (backoff 750 ms to 15 s, up to 6 tries), then replace the whole media session with a new generation and PeerConnection         | [connection-replacement.ts](../sdks/typescript/client/src/media/connection-replacement.ts), [receive-stall.ts](../sdks/typescript/client/src/media/receive-stall.ts) |
| Sync socket dies                                                         | Reconnect with jittered backoff (250 ms doubling to 5 s), then resume by replaying missed events (up to 2048 events / 2 MiB) or a fresh snapshot | [v1-client.ts](../sdks/typescript/client/src/sync/v1-client.ts), [recovery_reader.ex](../apps/sync/lib/chalk_sync/stateholder/postgres/recovery_reader.ex)           |

A phone or tablet that locks stops answering ICE, and the SFU closes its media session about 20 s later (ICE timeouts of 5 s and 15 s, [peerfactory.go](../features/media/sfu/internal/media/peerfactory.go)). So a page that comes back after at least 15 s hidden, with its connection not up, skips the in-place ICE restart and replaces its media session at once on the seat it still holds ([hidden-page-resume.ts](../sdks/typescript/client/src/media/hidden-page-resume.ts)).

Two clocks decide when a drop becomes a departure, and they are deliberately different:

- **The client's recovery clock is 60 s** (`MEDIA_RECOVERY_TIMEOUT_MS`, [lifecycle.ts](../sdks/typescript/client/src/connection/lifecycle.ts)). After that it stops retrying and shows "Connection lost" with a Rejoin button.
- **The server's seat clock is about 120 s.** Each Sync ping (every 20 s) renews a Postgres presence lease to now + 120 s ([presence.ex](../apps/sync/lib/chalk_sync/stateholder/postgres/presence.ex)). The API sweeps expired leases and issues the same `participant_leave` a Leave button would ([participant_presence.go](../apps/api/internal/adapters/postgres/participant_presence.go)). After a Sync database blip the sweep ignores leases for 120 s, so a server hiccup can't empty a room.

So between 60 and 120 s the seat is still held and only Rejoin gets the student back. If the seat expires, the client tells "you were disconnected" apart from "you left" by its own state, not the event. This flow is model-checked in [docs/statecharts/3-network-drops](statecharts/3-network-drops/README.md).

Intent survives drops too. A mute is an "owed off" that is retried (1 s to 30 s backoff) until Sync confirms it, across any number of reconnects ([media-controller.ts:50-62](../sdks/typescript/client/src/space-client/media-controller.ts)); a reconnect never turns a muted mic back on. Chat messages, reactions and hand raises sent while reconnecting are queued and sent on return ([offline-actions.ts](../sdks/typescript/client/src/space-client/offline-actions.ts)).

**On the server side**, a slow Sync socket can't grow memory: each socket's outbound queue is capped at 256 events, 1 MiB or 5 s age, and overflow closes the socket with "delivery recovery required" so the client resumes cleanly ([outbound_queue.ex](../apps/sync/lib/chalk_sync/transport/outbound_queue.ex)). The API retries SFU calls on 502/503/504 or transport errors up to three times with the same `operationId`, so a retry can never double-apply ([adapter.go](../apps/api/internal/adapters/chalksfu/adapter.go)).

**If the control plane itself goes away**, calls keep running. The SFU forwards a source only under a 60 s lease, which the API renews every 5 s from Postgres ([source_leases.go](../apps/api/internal/providerbridge/source_leases.go)). An API restart or deploy is shorter than the lease, so nobody notices; a longer outage stops forwarding when leases lapse. **If an SFU node dies**, the API detects silence within about 3 s, reserves the whole Episode on another node, bumps the binding generation, and clients rejoin with fresh sessions. There is no seamless PeerConnection migration; that is a deliberate non-goal ([sfu-design.md](plans/sfu-design.md)).

## Level 5: tell the user, and tell us

**The user sees honest states, not frozen frames.**

- A drop under 2 s is hidden entirely. Longer ones show "Reconnecting", then "Still reconnecting…" after 20 s, then "Back in the call" for 3 s on return ([ConnectionStatus.tsx](../sdks/typescript/react/src/components/connection-status/ConnectionStatus.tsx)).
- A tile the SFU paused for congestion shows "Video paused for network" instead of a frozen picture. The SDK polls subscription state every 2 s while paused ([subscription-delivery.ts](../sdks/typescript/client/src/media/subscription-delivery.ts)).
- The header shows link quality from 1 s `getStats()` samples in 10 s windows: weak at 5% loss or 400 ms RTT, poor at 15% or 800 ms, with hysteresis so it doesn't flicker ([link-quality.ts](../sdks/typescript/client/src/media/link-quality.ts)).
- Audio blocked by autoplay rules shows a sticky "Sound is off" toast with a "Turn sound on" button.

**We see it in telemetry.** The SDK sends call-stats windows (loss, RTT, jitter, freezes, paused vs hidden videos) to the API ([stats.go](../apps/api/internal/sdktelemetry/stats.go)). Alerts fire on SFU overflow, readiness, TURN mint failures, retirement debt, and on two or more Participants in one Episode reporting stuck audio within 10 minutes. One report usually means one person's Wi-Fi; several mean us ([sfu-runbook.md](../infrastructure/observability/production-alerts/sfu-runbook.md)).

## What's proven

The SFU's [constrained_link_test.go](../features/media/sfu/tests/constrained_link_test.go) runs real Pion peers through a user-space netem link and asserts: bandwidth cut to 700 kbps moves the camera to `l` within 2.5 s with no audio gap over 250 ms; 2% loss changes nothing; 10% loss keeps media flowing; a 2 s blackout costs no more than the blackout itself; and the best layer comes back within 12 s. [no_twcc_test.go](../features/media/sfu/tests/no_twcc_test.go) covers clients that only send REMB, and [icetcp_test.go](../features/media/sfu/tests/icetcp_test.go) covers UDP-blocked networks. Live soaks on staging run classes on a real node.

Above the SFU, the evidence is thinner: there is no browser-level end-to-end test under packet loss or throttled bandwidth, only an online/offline toggle in [board.e2e.ts](../tests/board.e2e.ts).

## Known gaps

- **No mobile network-change handling.** Wi-Fi to cellular is caught only indirectly, by ICE going `disconnected` and a restart 2 s later. No `NWPathMonitor` or `ConnectivityManager` hook.
- **Opus runs FEC only.** No DTX (silence suppression) and no RED (redundant audio), both of which help most on lossy mobile links.
- **The 60 s / 120 s gap.** A user whose client gave up at 60 s still holds a seat for another minute but needs to press Rejoin.
- **The direct Sync path** (skipping the Cloudflare Tunnel, roughly 800 ms to 90 ms in one trial) is off by default and nightly-only ([direct-sync-path.md](operators/direct-sync-path.md)).
