# Media layer

Chalk carries every call's audio and video through its own SFU in `features/media/sfu`. The SDKs talk to it, `apps/api` places calls on SFU nodes and signals for them, and `apps/sync` decides who may publish. One Episode lives on exactly one SFU node for its whole life unless that node is lost.

## Who owns what

| Responsibility                                                   | Where it lives                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Capture, publish and subscribe in the browser and app            | `sdks/typescript/client/src/media` ([sfu.ts](../../sdks/typescript/client/src/media/sfu.ts), [local-transceiver.ts](../../sdks/typescript/client/src/media/local-transceiver.ts) sets the camera's two simulcast layers, 1.5 Mbps and 650 kbps)                                                          |
| Who may publish which source, and the Episode's live state       | `apps/sync` ([media_plane.ex](../../apps/sync/lib/chalk_sync/media_plane.ex), [recording_plane.ex](../../apps/sync/lib/chalk_sync/recording_plane.ex))                                                                                                                                                   |
| Signaling, session create and source grants on behalf of the SDK | `apps/api` [mediaplane](../../apps/api/internal/mediaplane) and the [chalksfu adapter](../../apps/api/internal/adapters/chalksfu/adapter.go)                                                                                                                                                             |
| Choosing a node for a new Episode                                | [fleet_placement.go](../../apps/api/internal/adapters/chalksfu/fleet_placement.go)                                                                                                                                                                                                                       |
| Adding and removing window nodes as demand changes               | [sfufleet](../../apps/api/internal/sfufleet) with the DigitalOcean [sfu_window.go](../../apps/api/internal/adapters/digitalocean/sfu_window.go)                                                                                                                                                          |
| Moving an Episode off a lost node                                | [recovery.go](../../apps/api/internal/adapters/chalksfu/recovery.go) and [fleet_loss.go](../../apps/api/internal/adapters/chalksfu/fleet_loss.go)                                                                                                                                                        |
| Forwarding RTP, admission, congestion, the host guard and drain  | `features/media/sfu/internal/media` ([admission.go](../../features/media/sfu/internal/media/admission.go), [guard.go](../../features/media/sfu/internal/media/guard.go), [drain.go](../../features/media/sfu/internal/media/drain.go), [reserve.go](../../features/media/sfu/internal/media/reserve.go)) |
| Every SFU setting with its default and range                     | [config.go](../../features/media/sfu/internal/config/config.go) and [node.json](../../features/media/sfu/internal/config/node.json)                                                                                                                                                                      |
| Recording capture, over WebRTC or the local capture tap          | `apps/api` [recordercapture](../../apps/api/internal/recordercapture), [recorderworker](../../apps/api/internal/recorderworker) and `cmd/recorder-capture`; the tap's wire format is in [protocol/capture_tap.go](../../features/media/sfu/protocol/capture_tap.go)                                      |
| Node deployment                                                  | [infrastructure/sfu](../../infrastructure/sfu/README.md), DigitalOcean region `sgp1` by default                                                                                                                                                                                                          |
| Diagnostics                                                      | `pnpm diagnose` ([diagnose.md](../diagnose.md)), the SFU's OTLP metrics and named events ([observability.md](../observability.md)), and the [SFU alerts runbook](../../infrastructure/observability/production-alerts/sfu-runbook.md)                                                                    |

## How a call flows

```mermaid
flowchart LR
  SDK["SDK (sdks/)"] -->|"join, signaling"| API["apps/api mediaplane"]
  API -->|"place by best fit"| Fleet["chalksfu fleet"]
  Fleet -->|"create session, mutual TLS"| SFU["SFU node (features/media/sfu)"]
  Sync["apps/sync"] -->|"publish allowed"| API
  API -->|"source grant"| SFU
  SDK <-->|"Opus and VP8 over UDP"| SFU
  SFU -->|"Unix socket tap or WebRTC capture"| Rec["recorder-capture (apps/api)"]
  Win["sfufleet controller"] -->|"open window nodes"| Fleet
```

1. **Placement.** When the first Participant joins, the API picks a node by best fit: of the nodes with room for the class at its expected size, the one with the least room left, so classes pack onto busy nodes and a large class still finds a home. Room is the node's packet budget less what it reserves, read from each node's `/readyz`. A draining node, a node whose host guard is closed and a node on an old protocol get nothing new.
2. **Admission.** The node reserves packets per second for the whole class at its peak size, from its own `episodePackets` table. A join past `SFU_PACKET_BUDGET` gets 429 `capacity_exceeded`, and a join whose microphones, camera uplinks and screen share cannot fit under `SFU_EPISODE_PACKET_CEILING` is refused, so an admitted class is never paused wholesale.
3. **Forwarding.** Media is Opus and VP8 on one UDP socket. Each subscription forwards one simulcast layer and rewrites sequence numbers, timestamps and VP8 picture IDs so every subscriber sees one continuous stream. Each subscriber has its own paced downlink with a congestion estimate, and audio and repairs go first. A source forwards only while Sync's grant is live.
4. **Recording.** A capture session is a receive-only pull that takes no Participant slot. When `SFU_CAPTURE_TAP_PATH` is set, a recorder on the same node reads decrypted packets from a Unix socket with no WebRTC at all; it is off in every deployed environment today ([recording-transcription.md](../recording-transcription.md)).
5. **Scaling out.** The `sfufleet` controller reads every node's `/readyz`, packs live growth, recently refused classes and upcoming bookings onto the free room, and opens 2 vCPU window nodes for what does not fit. While a node boots, a refused join gets `capacity_wait` and asks again.
6. **Node loss.** A node that stops answering, or answers from a new boot, counts as lost. The API reserves the Episode's whole shape on another node and commits the binding move, and Participants rejoin there. A draining node is not lost: its calls continue and it takes no new ones.

## Measured capacity

These numbers come from the `sgp1` benches and soaks in [sfu-capacity-calibration.md](../plans/sfu-capacity-calibration.md) and the defaults in [node.json](../../features/media/sfu/internal/config/node.json).

| Node                                                | Packet budget | Concurrent classes admitted                                              | Largest single class                                                                                                |
| --------------------------------------------------- | ------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| 1 vCPU (`s-1vcpu-1gb`, staging)                     | 22,000        | 3 recorded three-person classes                                          | 16 Participants by setting; not benched above three-person classes                                                  |
| 2 vCPU (`s-2vcpu-2gb`, production and window nodes) | 36,000        | 6 recorded or 8 unrecorded three-person classes, or 3 six-person classes | 16 Participants (`SFU_MAX_EPISODE_PARTICIPANTS`, adjustable up to 64); a 14-person class prices at the whole 36,000 |

A 2 vCPU node's own CPU is about 4% fixed plus 4% per recorded class, and six classes is the last count under the line where host steal would cause stalls, which is why the budget stays at 36,000. Benches ran 16 recorded classes on that node without a stall, so the budget, not the CPU, is the binding limit on a quiet host. The ops trigger for a second standing node is an evening peak above 3 concurrent three-guest classes or the first six-guest class.

## Limits of the current design

There is no 4 vCPU node size in [node.json](../../features/media/sfu/internal/config/node.json), so nothing above 2 vCPU is measured. An Episode never spans nodes, so one class is capped by what one node can carry and by `SFU_MAX_EPISODE_PARTICIPANTS`. A node that is busy but healthy keeps its calls: the host guard and drain only stop new Episodes, and the API moves an Episode only when its node is lost. All nodes run in one region, so Participants far from `sgp1` reach it over the long path.
