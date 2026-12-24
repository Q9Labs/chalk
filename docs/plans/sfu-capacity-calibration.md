> **Plan, not authority.** This is one of our plans. It may be stale or wrong, and code, contracts and checks win wherever they disagree. Verify any claim here against code before relying on it.

# SFU packet budget calibration

Why the SFU nodes admit as many Episodes as they do. The values (packet budget and steal limit per node
size) live in `features/media/sfu/internal/config/node.json`; read them there, not here.

## Decision

A shared vCPU gives steady own CPU and bursty host steal. Media stalls when our demand
approaches what steal leaves, so the budget must hold for the worst burst, not the average.
The sizing model is `own / (1 - steal)`, kept at about 65% or below with 52% steal. That is
a model assumption, not an upper bound: the production soak saw 68% steal at its maximum.

- Admission reserves one camera per Participant, because nothing in Chalk publishes a second. A 3-person class with a screen share reserves 4,200 packets/s, and 5,510 when it is recorded (the capture pulls every track). Real cameras send less than the reservation assumes: production camera uplinks ran 218 packets/s at the median and 299 at p95 over 26 days, against 390 reserved.
- A 2 vCPU node ($18, production) admits 6 recorded or 8 unrecorded three-person classes at the 36,000 budget. On a 2026-12-09 `sgp1` bench with one camera at the 2.5 Mbps / 650 kbps caps and the screen always shared, its own CPU was 12.5% at 2 recorded classes, 21.3% at 4, 28.2% at 6 and 36.4% at 8. That is about 4% of the node per recorded class on top of about 4% fixed overhead. Six classes is the last count under the 65%-at-52%-steal line (own CPU 31.2%), so the budget stays at 36,000. At production's median camera bitrate (1.5 Mbps / 350 kbps) the same node ran 8 classes at 30.0%.
- A 1 vCPU node ($6, staging) admits 3 recorded classes at the 22,000 budget. At the median bitrate it ran 3 classes at 28.1% own CPU and 4 at 31.2%; it was not measured at the caps. With two cameras, four classes there reached 88% and stalled.
- The SDK now caps the camera's `h` layer at 1.5 Mbps, but the reservation keeps the 2.5 Mbps costs (300 per subscriber, 390 on the uplink), because mobile builds and published SDK packages from before the cap keep sending 2.5 Mbps, and the API's window drain floor was 36,000 until Step 1 below. A 2026-12-09 `sgp1` bench at the 1.5 Mbps / 650 kbps caps ran the 2 vCPU node at 30.2% own CPU with 8 recorded classes, 34.5% with 10, and 31.9% with 10 unrecorded; the 1 vCPU node ran 4 recorded classes at 27.0%, 5 at 34.9%, and 5 unrecorded at 30.4%. Real Chrome sends about 169 packets/s on `h` and 64 on `l` at the new cap, so once the old builds age out the costs can drop to 180 and 270 (4,070 per recorded class, 3,120 unrecorded) with budgets of 30,000 and 18,000. That admits 7 recorded or 9 unrecorded classes on 2 vCPU and 4 or 5 on 1 vCPU, all under the 31.2% line; the API's drain floor has to drop to 30,000 before the nodes do. Step 1, the API drain floor (`MinWindowPacketBudget` = 30,000, accepting both 36,000 and 30,000), is in place; Step 2, the costs and node budgets, waits until the old builds age out. The SDK has since lowered the camera to 900 kbps on `h` and 350 kbps on `l`, which sends fewer packets than the 1.5 Mbps cap above; that rate is not measured yet, and the reservation does not move for it, because the same old builds still send up to 2.5 Mbps.
- Every bench level up to 16 recorded classes on the 2 vCPU node and 12 on the 1 vCPU node ran without a microphone, camera or screen stall. Those counts are far above the admitted ones, because the bench saw 1% mean steal. At 17 classes the 2 vCPU node refused the join for `SFU_MAX_SESSIONS` (64), not for CPU.
- Staging stalled once demand over available CPU passed about 75%. Production ran clean at 9 classes with the guard at 50% (60%), and stalled at 10.
- Production's steal guard (40%) closes admission before steal reaches the range where 6 recorded classes would hit 75% (62% steal). Staging keeps 25% so the guard is easy to exercise. The guard stops new Episodes only, so running calls ride out a burst on the headroom.
- A single Episode is capped at 11,520 reserved packets/s. At that ceiling the allocator pauses cameras for congestion rather than dropping audio or screen share. A 5-person class reserves 10,500 and fits under it; a 6-person class would reserve 14,700, so the allocator holds its camera downlinks about 3,200 packets/s below their top layers at the caps. Its mandatory media (every microphone hop, the camera uplinks and the screen share) is 5,700. A 10-person call with one camera each reserves nearly a whole node, so nothing else is admitted while it runs.

Failures worth remembering:

- Stalls on the 1 vCPU node at four classes sat on the :00 and :30 marks, where steal reached 45 to 52% for 10 to 20 s. A one-hour soak misses these tails, so soaks must span those marks.
- One microphone stall event (24 microphones, 3.3 s) is not explained by steal. Samples every 10 s cannot rule out a shorter burst.

**Second node trigger.** One production node carries 6 recorded classes of 3 guests and 3 classes of 6 guests (both derived from the budget and the bench). Alert and ask the SFU lead for a second node when the evening peak passes 3 concurrent 3-guest classes or the first 6-guest class appears.

## Growth past the budget

A class that is already running may take the node's charges to 1.5 times the budget while its measured
traffic stays under the admission line (`growthShare` in
`features/media/sfu/internal/media/measured_admission.go`). The budget still decides where a new class
goes. A 2026-12-23 `sgp1` bench chose the multiple on a 2 vCPU node. Classes of 4 joined with
microphones only until the node refused. Then everyone's camera and one screen per class came on within
9 s and stayed on for a minute, after which half the classes switched video off. Two classes were
recorded over the capture tap on the same node, except in the row marked "no tap".

| Charges                               | Seated / refused | Peak packets/s | Own CPU while all on, mean / max | Audio packets lost while all on | Cameras while all on  |
| ------------------------------------- | ---------------- | -------------- | -------------------------------- | ------------------------------- | --------------------- |
| 1.0x (before)                         | 42 / 22          | 37,459         | 37% / 42%                        | 0 of 304,000                    | some pause            |
| 1.5x                                  | 63 / 1           | 39,635         | 46% / 54%                        | 0 of 465,000                    | all pause in 10 s     |
| 1.5x, cameras at the old 2.5 Mbps cap | 63 / 1           | 49,071         | 52% / 58%                        | 0 of 465,000                    | all pause in 10 s     |
| 2.0x                                  | 84 / 4           | 53,673         | 58% / 62%                        | 0 of 629,000                    | all pause, few return |
| 2.0x, no tap                          | 84 / 4           | 65,285         | 55% / 88%                        | 3,618 of 629,000                | all pause             |

- At 1.5x the queues drained within 23 s of the switch. Cameras at the current cap were back 9 to 13 s
  after half the classes switched video off; at the old cap only a few came back. At 2.0x almost none
  came back even at the current cap, which is why the multiple is 1.5.
- Steal spikes cost audio at both limits. In the runs that added WebRTC recorders, 1.5x lost 319 of
  495,000 audio packets at 25% steal and 1.0x lost 351 of 380,000 at 42%.
- 1.5x with everything on is above the 31.2% own-CPU line of the steal model, so it would not hold
  through 52% steal. So is 1.0x once small classes fill it. The 2.0x runs raised the session
  limit from 64 to 128.
- A node's session limit (`maxSessions` in node.json) is 128 on 2 vCPU and 80 on 1 vCPU, just above the
  127 and 78 sessions its charges can seat at 1.5x: classes of two, each with two WebRTC recorders. So
  charges fill a node first. At 1.5x the 2 vCPU node seats about 66 people in classes of three.
- Not measured: a 1 vCPU node, and 1.5x with everything on under steady steal. The benches saw only
  spikes, up to 38%.

### Ten minutes at 1.5x, with recordings

The same fill ran in the production containers with their limits: 1,400 MB for the SFU, and 384 MB and
half a CPU (25% of the node) for the capture worker. Everything stayed on for ten minutes. The worker
recorded that many classes over the tap and uploaded them to a stand-in control plane.

| Recordings             | Worker CPU, mean of its 25% | Worker peak memory | Recorded audio lost | Recorded video lost | Longest hole in video |
| ---------------------- | --------------------------- | ------------------ | ------------------- | ------------------- | --------------------- |
| 4                      | 20.2%                       | 195 MB             | 0                   | 20 of 1,700,306     | 0.03 s                |
| 5                      | 22.4%                       | 267 MB             | 0                   | 0.2%                | 1.4 s                 |
| 6                      | 23.3%                       | 313 MB             | 0.05%               | 1.6%                | 4.2 s                 |
| 8                      | 23.8%                       | 319 MB             | 0                   | 3.1%                | 3.0 s                 |
| 8, cameras at 1.5 Mbps | 23.9%                       | 319 MB             | 0.05%               | 19%                 | 3.8 s                 |
| 12, on for two minutes | 25.0%                       | 319 MB             | 0.3%                | 8.5%                | 5.0 s                 |

- **Four recordings is the most one worker keeps whole.** It runs out of CPU, not memory. Above four it
  is held at its limit and drops video first. Cameras sent 900 and 350 kbps, the current caps, except in
  the row marked 1.5 Mbps.
- The calls held. Over nine minutes with everything on, each ten-minute run lost 0 to 525 of 5.48 million
  live audio packets, in minutes when steal reached 18% or more. The SFU's own CPU averaged 43% to 46% and reached
  69%, and its memory peaked at 293 MB.
- Neither container was killed or restarted during a run.

### Twelve recordings with a whole CPU

The capture worker's cap went from half a CPU to one, and a second bench on 2026-12-23 ran it beside the
SFU, with the worker's held pieces from #2135 and its control plane stopped for 60 s, eight minutes in.
"Evening" is 99 people in 33 classes, mostly microphones, with 20 cameras and 12 screens in the 12
recorded classes. Admission would stop such a node at about 66 people, so that run raised the packet budget.

| Run                     | Recorded | Worker CPU, mean of one CPU | Worker peak of 512 MB | Lost before the stop, sound / video | Sound lost in the stop | Live audio lost, with / without the worker |
| ----------------------- | -------- | --------------------------- | --------------------- | ----------------------------------- | ---------------------- | ------------------------------------------ |
| Evening                 | 4.1 MB/s | 42%                         | 337 MB                | 0 / 0.001%                          | 48 s                   | 0 / 2 of 5.84 million                      |
| 1.5x, everything on, 8  | 4.7 MB/s | 44%                         | 380 MB                | 0 / 0.001%                          | 49 s                   | 3 / 4 of 5.49 million                      |
| 1.5x, everything on, 12 | 6.7 MB/s | 72%                         | 445 MB                | 0 / 0.001%                          | 57 s                   | 1 / 4 of 5.49 million                      |

- **Twelve recordings stay whole beside a full node** while the control plane answers. The node was 87%
  busy at the most loaded of these, so there is little left for steady steal.
- **The worker needs the 512 MB.** At 384 MB, saving the held pieces after the stop took it past
  `MemoryHigh`. The kernel slowed it to 5% of a CPU, and none of the eight recordings with everything on finished.
- **A stop costs sound as well as video.** The worker holds 96 MB, which these loads fill in 3 to 12 s.
  With everything on, twelve recordings also lost up to 2.3 s of sound at a time for a minute after it.
- **The SFU comes first by its unit's weight.** With two spinning processes in each container and no
  cap, `--cpu-shares=128` gave each container one CPU. `CPUWeight=10` gave the SFU 1.81 and the worker 0.18.

## Not proved

- The five-hour, three-class staging soak has one pass and one fail. The failing run stalled in its first minute, when steal spiked to 54% and own CPU reached 59%. A start-up ramp or the spike could explain it, so the staging capacity comes from the model, not from a passing soak.
- Production is proved only for five classes over three hours at about 33,700 packets/s, below the 36,000 budget. Sustained traffic at the budget is unproved.
- That soak kept steal and own CPU as separate aggregates, never paired. Without pairs nobody can say whether five classes stayed under 75% inside the bursts.
- The per-SKU bench ran each shape for 10 to 15 minutes, off the Pakistan and Dubai evening peak. It did not measure capture cost.
- The one-camera bench held each level for 2 minutes in a step-up, not a fixed 10-minute hold, and saw almost no steal. Its admitted counts come from the steal model applied to its own-CPU curve, not from a soak at those counts.

## Soak acceptance

The production canary runs three hours at five classes on the production node. It must record paired 10 s steal and own-CPU samples, which costs nothing extra, and re-read the deployed guard setting at its start, because a redeploy could change it.

The staging proof runs `TestLiveSmokeClasses` for 5 hours at 3 classes (budget 22,000), covers the :00 and :30 marks and allows no microphone stall over 500 ms. The test fails a run that breaks the stall rule, reports another budget, or lacks the marks or the node's 10 s capture. The [SFU README](../../features/media/sfu/README.md#tests) has the command.

Capacity tests on the production node use short-lived bench droplets: at most USD 1, deleted by ID.
