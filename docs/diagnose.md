# diagnose: questions about calls, answered with proof

`pnpm diagnose` answers "what went wrong, for whom, and how sure are we" about Episodes, join attempts, jobs, and the days of a Space, a Tenant or the platform. It prints a compact line format built for agents (every line starts with a keyword or a handle you can grep or pass back), and `--json` gives the same view as one versioned object. `pnpm diagnose:call <episode-id>` is the older single-call report; `diagnose call` runs it too.

For a live incident, start in Axiom with the trace or request ID ([Follow an incident](observability.md#follow-an-incident)). Reach for `diagnose` when you want a verdict you can trust about one Episode, or to sweep a fixture world.

## Worlds

Every command except `call` reads one world:

- `--fixture nov18` (or a path to a world module) reads a fixture world, which is plain data. Every command works on a fixture.
- `--live --tenant <uuid> --episode <uuid>` reads one Episode from the real stores, read-only, and opens its `episode` view unless you name another command. It needs `CHALK_DATABASE_URL` for the declaration and seats, `AXIOM_TOKEN`, `AXIOM_ORG_ID` and `CHALK_LOG_DATASET` for the rows, and reads each seat's client watermark from the telemetry ledger. Across Episodes, live mode has `sweep` (below); `attempt`, `day`, `space`, `tenant`, `platform`, `pattern` and `window` still need a fixture.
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
```

`sweep` lists every Episode open in the window (all Tenants unless `--tenant` narrows it), the flagged ones first. A flagged Episode shows each person with their role (the Tenant's role from the seat's metadata, then Chalk's), client OS, browser, country, median and worst round trip from `call_stats`, and how many samples went over TCP, then its findings and the `next:` commands that open it:

| level      | finding                                                       | from                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `broken`   | the alert's failure name                                      | a client report the connection-report alert classifies (`connection-reports.apl`, the same query text): stuck audio, failed join or media start, exhausted recovery, projection mismatch                                                                                                                                                                                                                                                                              |
| `broken`   | `recording_failed`                                            | a Recording whose status is `failed`, with its jobs                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `degraded` | `recording_not_completed`                                     | a Recording not completed an hour after its Episode ended                                                                                                                                                                                                                                                                                                                                                                                                             |
| `broken`   | `autoplay_blocked`                                            | a stuck-audio report whose `play()` the browser refused (`NotAllowedError`): the viewer hears nothing until they click the page                                                                                                                                                                                                                                                                                                                                       |
| `broken`   | `mic_denied_loop`                                             | two or more consecutive seats of one person reported the microphone permission denied and each was replaced within 5 min: rejoining can't fix it until they allow the microphone                                                                                                                                                                                                                                                                                      |
| `degraded` | `reconnect`, `sync_socket_closed`, `tcp_fallback`, `high_rtt` | the seat's own telemetry: reconnect attempts, Sync socket closes with a code other than 1000 or 1001, `call_stats` samples over TCP, a median round trip above `healthy_rtt_ms` in `infrastructure/observability/production-alerts/call-verdict.json`                                                                                                                                                                                                                 |
| `degraded` | `never_arrived`                                               | the Tenant's server made the person a seat at least 2 minutes ago and no browser ever sent telemetry for any of their seats, read over a window that covers their whole time in the Episode: the link was never opened, or the page failed before the SDK loaded                                                                                                                                                                                                      |
| `note`     | `seat`, `ghost_seat`                                          | `seat`: one line per seat of a person who had more than one seat or whose seat failed to join, saying how long they were away, why a failed join failed (the code, failed Sync connects with each close code and what it means, Sync dial timeouts, media HTTP errors), when it went live, and how it ended, with the page going hidden just before a leave as the nearest clue to why. `ghost_seat`: a seat made seconds after a leave that never joined and expired |
| `note`     | `telemetry_refused`                                           | uploads the API refused for the seat (`sdk.telemetry.rejected`); `participant_gone` means the seat had already left                                                                                                                                                                                                                                                                                                                                                   |

Client reports are reported, not ledger-checked, so `clean` means no report arrived, never that the call was healthy. Open a flagged Episode with `diagnose call <episode uuid>` for the full report, or its live verdict. `--json` prints the same judgement, and `--strict` exits 3 when anything is flagged.

### Why did a recording or transcript fail?

```sh
CHALK_DATABASE_URL=<read-only url> pnpm diagnose check --live --tenant <tenant uuid> --recording <recording uuid>
```

`check` judges every job of the Recording, however long ago it ended, and prints each finding with its hop and facts; `diagnose job <job uuid>` with the same flags opens one job, and `diagnose evidence <finding>` shows what proves it. `recording.not_ready` covers the capture and render jobs and `transcript.not_ready` the transcription job and its Transcript. Each finding names the hop that failed:

| hop                      | what the evidence shows                                                                                                                                                                                                                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `claim`                  | No recorder claimed the capture: the Episode stopped the Recording first (`capture_stopped_before_completion`, with how long after the job was created), or the reservation expired 10 minutes after its start (`capture_reservation_expired`).                                                                          |
| `capture_commit`         | The recorder accepted packets but committed no media bundle.                                                                                                                                                                                                                                                             |
| `capture`, `render`      | The job failed with the code shown, after the attempts listed. An empty capture whose recorder accepted no packet lands here with an unknown module: the recorder doesn't count packets it dropped, so the evidence can't say whether media reached it.                                                                  |
| `transcription_source`   | The transcription source expired, before any worker claimed the job or during an attempt; the finding says whether anyone re-armed it (`docs/operators/recording-transcription-rearm.md`).                                                                                                                               |
| `provider`, `transcribe` | The Transcript failed with the dispatcher's code: `provider_rate_limited` (HTTP 429), `provider_payment_required` (HTTP 402, credit or in-flight budget), `provider_rejected` (another 4xx, and every 402 before 6 Dec 2026; the API's `transcription.dispatcher_assignment_failed` log line has the status), and so on. |

A job still pending or running is open, so it gets no verdict yet.

A client row counts as evidence only when the telemetry ledger stored it; anything else is ignored and counted on stderr ([Watermarks and gaps](telemetry-delivery.md#watermarks-and-gaps)). Server sources have no complete watermark yet, so a live verdict stays `partial` until they do. A server's log line that predates the kernel (the SFU's `sfu.publication.held`, `sfu.unmute.first_voiced` and `sfu.media.ingress`) has no `event_id` or `est_server_ms`, so it is cited by its Axiom `_rowId` and timed by its `_time`, the server's own clock; a client's legacy row never is, because its `_time` is when the API received it.

`audio.not_heard` reads only those SFU lines. It is broken when two snapshots of the unmuted microphone show the same packet count at least 5 s apart, and a pass needs a voiced packet after each unmute. An unmute with packets but no voiced one stays unknown: a silent speaker, Opus DTX and a dead microphone all send unvoiced packets, and no client capture level tells them apart. Without an SFU watermark a mute line may be missing, so a live read can pass a seat or leave it unknown but never calls it broken. Pass `--store <file>` to keep verdicts across runs; without it a live read is `read=fresh`.

## Read a verdict

```text
episode ep_9feb tenant=TH outcome=broken coverage=partial(board) checked=9/13 asof=2026-11-19T01:00Z rules=e679be28
anchor=2026-11-18T09:45Z local=14:45+05:00 dur=60m seats=4
f_5b55 broken audio.not_heard pt_4c1e(Haris) +07:10..+10:40 hop=sfu_ingress module=unknown upstream=unknown ev=ev_a1f3
fact: microphone ingress stuck at 10480 packets [ev_a1f3,ev_d2e4]
fact: microphone unmuted [ev_c9d0,ev_e7f8]
f_d2a1 expected end.time_limit all +60:00 reason=end.time_limit ev=ev_0b9e
gap: board.view_jumped all 4 seats: board.camera not emitted by client 3.1.0
next: diagnose evidence f_5b55 --fixture nov18
```

Read all three parts before you say anything about a call:

- **outcome** is `broken`, `degraded`, `expected`, `healthy` or `unknown`. `healthy` needs every planned check to run on complete evidence, so it never appears next to `coverage=partial`.
- **coverage** is `complete` or `partial(areas)`, and `checked=c/e` counts the checks that could decide. Each `gap:` line is a reason coverage is partial. A check passes only when its required facts are present, never on silence.
- **disagreement** (`disagree ...`) means two witnesses contradict each other. Treat it as unproved until you've read its `evidence`.

A `fact:` is something rows say, with their `ev_` handles in brackets. `upstream=unknown` means the evidence stops at that hop, so don't name a cause past it. `UNEXPLAINED` (a failure no check explains) counts as broken, and `unchecked` or `stale` never reads as healthy. Times are relative to the item's start (`+07:10`) in item views and UTC or tenant-local `HH:MM` in day views. Handle prefixes (`ep_`, `pt_`, `cs_`, `f_`, `ev_` and the rest) are in `observability/registry/ids.json`, and the golden outputs in `scripts/diagnose-call/golden/` are the reference for every line shape.

## Ask

| Question                                       | Command                                                                                                                |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| How did a tenant's day go?                     | `diagnose day TH 2026-11-18` (or `today`, `yesterday`, `--symptom <code>`)                                             |
| What happened in one Episode, attempt or job?  | `diagnose ep_9feb`, `diagnose attempt cs_6d5e`, `diagnose job job_4a3b`                                                |
| How did a Space, a Tenant or the platform do?  | `diagnose space spc_5bac 2026-11-18`, `diagnose tenant ten_1f0c 2026-11-18`, `diagnose platform production 2026-11-18` |
| Is the proof behind a finding enough?          | `diagnose evidence f_5b55`                                                                                             |
| How has one person fared?                      | `diagnose participant usr_th-1041 --since 30d` or `--from 2026-11-01 --to 2026-11-12`                                  |
| Where else does a symptom appear?              | `diagnose pattern audio.not_heard --tenant TH`                                                                         |
| What happened in a time window?                | `diagnose window TH --from 2026-11-18T09:00Z --to 2026-11-18T11:00Z`                                                   |
| Bring verdicts up to date                      | `diagnose check TH 2026-11-18`, `diagnose check ep_9feb`, `diagnose check --tenant TH --since 7d`                      |
| I only have a name, an id or a diagnostic code | `diagnose Haris`, `diagnose 3e4f5a6b-...`, `diagnose CHK-7K2Q`, any handle or raw hex prefix                           |

Every `next:` line runs as printed. A name matches as whole words anywhere in it, so `diagnose Hussain` finds "Syed Hussain Shoaib". A guest has no User, so a guest is their seats in one Episode that share a name and the metadata the Tenant set on the seat: a guest who rejoined three times is one match, while two public-link guests who share a name stay two. A lookup that matches several things prints `cand` lines; narrow it with `--tenant` or a handle. `--limit N` and `--budget TOKENS` page long views, and gaps print on every page.

Exit codes: `0` printed a view, `64` usage mistake, `69` no data source. With `--strict`, `3` when the outcome is broken or degraded, `0` only when it is healthy or expected over complete coverage, and `2` otherwise.

## Add a check

A check's declaration lives in its area file under `observability/registry/areas/` and its behaviour in `observability/rules/<code>.mjs`. `scripts/diagnose-call/proof/catalogue.mjs` joins and validates them on load. `observability/registry/README.md` covers the registry side.

1. Declare the area's new facts (`name`, `kind`, `per`, and the `events` that witness them) and the symptom (`code`, `item`, `per`, and its `witnesses` with the query that reproduces each). Run `pnpm run regen`.
2. Write `observability/rules/<code>.mjs`, exporting `symptom`, `expected`, `applies(declaration, seat)`, `decide(input)`, and `settle_ms` or `healthy_absent` when they apply. The kernel rejects a rule that cites rows it wasn't given, names a module that isn't a fault component, or passes on silence.
3. Add the fault scenario and its hop chain, which write `observability/fixtures/<code>/positive.json`, `observability/fixtures/<code>/healthy.json` and `observability/fixtures/<code>/chain/`. `observability/fixtures/end.wrong_screen/README.md` is the worked example. `node scripts/gates/obs-coverage.mjs` must pass (the positive fixture gives the finding, the healthy one gives none, and every fixture row comes from a chain hop), and `node scripts/gates/obs-chain-replay.mjs <code>` replays the hops. Then remove the symptom from `observability/registry/coverage-allowlist.json`.
4. Leave `scripts/diagnose-call/fixtures/nov18.mjs` and the goldens alone. Only a change to the CLI's output or a foundation check rewrites them: `DIAGNOSE_GOLDEN=write node --test scripts/diagnose-call/output/output.test.mjs`, then `uv run -q --no-project --with tiktoken python scripts/diagnose-call/golden/count_tokens.py`.

Any edit to the kernel, a registry fact or a rule file (even a comment) changes the `rules=` hash, so stored verdicts read as stale until `check` reruns them.

## Simulate a fault

`scripts/diagnose-call/sim/` runs every engine (`call`, `--live`, `sweep`) over the same simulated Episodes, so the three can't disagree unnoticed. `node --test scripts/diagnose-call/sim/` runs it in a few seconds, and the diagnose lane runs it on every PR that touches a producer.

- `scripts/diagnose-call/sim/timeline.mjs` writes one Episode as a timeline (seats, client telemetry, SFU, API and Sync lines, durable outcomes, Recordings) and builds every store from it: the Axiom rows, the Postgres state and the telemetry ledger. `scripts/diagnose-call/sim/engines.mjs` feeds each engine the way its real reader does.
- `scripts/diagnose-call/sim/faults.mjs` is the fault library. Each fault says which findings it must produce (kind, level, person), which kinds it rules out, and which engines must name it. Add a fault there when production shows a new failure, before you fix the rule.
- `scripts/diagnose-call/sim/invariants.test.mjs` checks properties that hold whatever the call: every produced kind is ranked, every field a rule reads is produced, every emitted event is read or listed in `scripts/diagnose-call/sim/unread-events.json`, and shuffling, replaying, time-shifting or adding another Episode's rows never changes a verdict.
- `scripts/diagnose-call/sim/inputs.test.mjs` fails Axiom, psql and the ledger command the ways they really fail, and expects a blocking gap or exit 69, never a clean verdict.

An assertion a known flaw breaks is a `todo` that names the flaw, so the suite stays green while it lists what is still wrong. Fixing the flaw means deleting its `todo`.
