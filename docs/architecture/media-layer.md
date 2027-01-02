# Media layer

Every call's audio and video goes through Chalk's own SFU in `features/media/sfu`, the only media provider. The SDK sends and receives the media, `apps/api` picks the SFU node and carries all signaling, and `apps/sync` decides who may publish. An Episode is bound to one node and moves only when that node is lost.

## Where each job lives

| Job                                                     | Where it lives                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Capture, publish, subscribe and reconnect               | `sdks/typescript/client/src/media` ([sfu.ts](../../sdks/typescript/client/src/media/sfu.ts)); the React and React Native SDKs build on it. [local-transceiver.ts](../../sdks/typescript/client/src/media/local-transceiver.ts) sends the camera as two simulcast layers, `h` at 1.5 Mbps and `l` at 650 kbps                                        |
| Who may publish a microphone, camera or screen          | `apps/sync` ([media_plane.ex](../../apps/sync/lib/chalk_sync/media_plane.ex)), which reaches the API through its [provider_bridge](../../apps/sync/lib/chalk_sync/provider_bridge)                                                                                                                                                                  |
| Joins, signaling and source grants                      | `apps/api` [mediaplane](../../apps/api/internal/mediaplane) and the [chalksfu adapter](../../apps/api/internal/adapters/chalksfu/adapter.go), which calls each node over mutual TLS                                                                                                                                                                 |
| Choosing a node for a new Episode                       | [fleet_placement.go](../../apps/api/internal/adapters/chalksfu/fleet_placement.go)                                                                                                                                                                                                                                                                  |
| Moving an Episode off a lost node                       | [fleet_loss.go](../../apps/api/internal/adapters/chalksfu/fleet_loss.go) and [recovery.go](../../apps/api/internal/adapters/chalksfu/recovery.go)                                                                                                                                                                                                   |
| Opening and draining window nodes                       | [sfufleet](../../apps/api/internal/sfufleet), run by `apps/api/cmd/sfu-window-controller` through the DigitalOcean [sfu_window.go](../../apps/api/internal/adapters/digitalocean/sfu_window.go)                                                                                                                                                     |
| Forwarding, admission, congestion, host guard and drain | `features/media/sfu/internal/media` ([admission.go](../../features/media/sfu/internal/media/admission.go), [allocator.go](../../features/media/sfu/internal/media/allocator.go), [guard.go](../../features/media/sfu/internal/media/guard.go), [drain.go](../../features/media/sfu/internal/media/drain.go))                                        |
| Every SFU setting, and each node size's packet budget   | [config.go](../../features/media/sfu/internal/config/config.go) and [node.json](../../features/media/sfu/internal/config/node.json)                                                                                                                                                                                                                 |
| Recording capture                                       | `apps/api` [recordercapture](../../apps/api/internal/recordercapture), [recorderworker](../../apps/api/internal/recorderworker) and `cmd/recorder-capture`; the local tap's wire format is [capture_tap.go](../../features/media/sfu/protocol/capture_tap.go). The whole pipeline is in [recording-transcription.md](../recording-transcription.md) |
| Deploying a node                                        | [infrastructure/sfu](../../infrastructure/sfu/README.md)                                                                                                                                                                                                                                                                                            |
| Diagnostics                                             | `pnpm diagnose` ([diagnose.md](../diagnose.md)), the SFU's metrics and named events ([observability.md](../observability.md)), the [SFU alerts runbook](../../infrastructure/observability/production-alerts/sfu-runbook.md), and bad networks in [network-resilience.md](../network-resilience.md)                                                 |

## How a call flows

```mermaid
flowchart LR
  SDK["SDK (sdks/typescript)"] -->|"join and signaling"| API["apps/api (mediaplane, chalksfu)"]
  SDK -->|"asks to publish"| Sync["apps/sync"]
  Sync -->|"publish allowed"| API
  API -->|"sessions and source grants, mutual TLS"| SFU["SFU node (features/media/sfu)"]
  SDK <-->|"Opus and VP8"| SFU
  SFU -->|"capture session or local tap"| Rec["recorder-capture"]
  Ctl["sfu-window-controller"] -->|"opens and drains window nodes"| SFU
```

1. **Placement.** When an Episode is created, the API picks its node by best fit: of the nodes with room for the class at its expected size, the one with the least room left. The expected size is the booked headcount but at least 3, because a class booked for two usually gets a silent staff member as well, or 4 for an unbooked class. Room is the node's packet budget less what it has reserved, read from each node's `/readyz` every second. A draining node, a node whose host guard is closed and a node on an old protocol get nothing new. Placement does not look at where Participants are.
2. **Admission.** The node charges each class packets per second from its own `episodePackets` table: every microphone, every camera's uplink and one screen share, the media it never lowers. A new class goes only where the budget has room for its charge. A class already there may grow past the budget, to 1.5 times it, while what the node really forwards stays under 90% of the budget; past either line a join gets 429 `capacity_exceeded`. A class recovering from a lost or restarted node may also take the charges to 1.5 times the budget. If everyone then turns everything on, the node pauses cameras and keeps audio and screens. A booked class has its full size held from the start; an unbooked class holds only its first join and reserves more as it grows.
3. **Forwarding.** Media is Opus and VP8 over UDP, with ICE-TCP on ports 50000 and 443 and Cloudflare TURN for networks that block UDP. Each subscriber gets one simulcast layer per camera, chosen by the SFU from its own estimate of that subscriber's link, which it spends on audio first, then the screen share, then cameras. The SDK pulls video only for tiles that are on screen. A source is forwarded only while Sync's grant for it is live.
4. **Recording.** The recorder joins with a capture session, a receive-only pull that takes no Participant slot and reserves packets for each track it pulls. With `SFU_CAPTURE_TAP_PATH` set, a recorder on the same node reads decrypted packets from a Unix socket with no WebRTC; that is off by default.
5. **More room.** Standing nodes are the always-on ones: static nodes listed in `CHALK_SFU_NODES`, and one per region in `CHALK_SFU_STANDING_REGIONS` that the window controller keeps and replaces blue/green on each release. The window controller packs live classes, refused classes and bookings starting within 25 minutes onto the room the fleet has, and opens 2 vCPU window nodes, up to 20, for what does not fit. While one boots, a refused call gets `capacity_wait` and asks again. A window node drains after the plan has held without it for 10 minutes.
6. **Node loss.** A node that has not answered for 3 seconds, or answers from a new boot, is lost. On the next request for that Episode the API holds room for the whole class on another node, then moves the binding, and Participants rejoin there with new sessions.

## What one node carries

Capacity is a packet budget per node size in [node.json](../../features/media/sfu/internal/config/node.json), not a head count. Each count is what admission lets in when the node holds only that shape of class; "recorded" has a capture pulling every track with a screen share running.

| Node                                            | Budget | Three-person classes | Five-person classes | Six-person classes | Largest class |
| ----------------------------------------------- | ------ | -------------------- | ------------------- | ------------------ | ------------- |
| 1 vCPU `s-1vcpu-1gb` (staging)                  | 22,000 | 5, or 3 recorded     | 2, or 1 recorded    | 1                  | 16            |
| 2 vCPU `s-2vcpu-2gb` (production, window nodes) | 36,000 | 8, or 6 recorded     | 3, or 2 recorded    | 3, or 2 recorded   | 16            |

- **Per class.** A class reserves 4,200 packets/s at three people, 7,000 at four, 10,500 at five and 11,520 at six. Above six, cameras are reserved as small tiles: 21,700 at ten, and the whole 36,000 from fourteen up.
- **One large class.** `SFU_MAX_EPISODE_PARTICIPANTS` is 16, and a class that size has a 2 vCPU node to itself. The setting goes up to 64, but microphones and camera uplinks alone pass 36,000 at 24 people (22 with a screen share), so 23 is the most that budget can admit.
- **Many classes.** Classes spread across nodes, so the fleet grows by whole nodes: each window node adds another 36,000, up to 20 of them beside the standing nodes.
- **Why 36,000.** On `sgp1` benches a 2 vCPU node spent about 4% of its CPU on fixed overhead plus 4% per recorded three-person class. Six is the last count that stays safe when the host steals half the CPU, and benches ran 16 on a quiet host without a stall. The measurements are in [sfu-capacity-calibration.md](../plans/sfu-capacity-calibration.md).

## How many people fit

Four limits count people, and they are different on purpose. `peopleLimits` in [sync-v1.json](../../contract/schema/sync-v1.json) holds all four, and the Go and Elixir code is generated from it.

| Limit           | People | What it bounds                                                                                                          |
| --------------- | ------ | ----------------------------------------------------------------------------------------------------------------------- |
| `seats`         | 500    | People the API and Sync keep in one Episode, with or without media.                                                     |
| `liveMedia`     | 16     | People with live audio and video in one Episode. It is the SFU's default, and the next person is told the call is full. |
| `recordingPlan` | 10     | People one Recording captures at a time.                                                                                |
| `booking`       | 200    | Expected people one booking lists. A booking above 16 is accepted, and still only 16 can have live media.               |

## What it does not do

- **A live Episode never moves off a healthy node.** The host guard and drain stop new Episodes only, and the API moves an Episode only when its node is lost, or drains and holds nothing of the Episode any more. An unbooked class that outgrows the room left on its node has joins refused even when another node is empty.
- **An Episode never spans nodes.** One class cannot be larger than one node admits, and every Participant connects to that node from wherever they are.
- **There is no node above 2 vCPU.** The node size table has those two sizes and nothing larger is measured.
- **Nothing caps the cameras a Participant receives or mutes silence.** Every tile on screen gets its video, and Opus keeps sending while nobody speaks.
