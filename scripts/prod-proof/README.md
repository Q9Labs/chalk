# Production proofs

Production proofs exercise the real service with disposable proof tenants. Commands, schedules, secret names, metric lists and per-proof mechanics belong in the scripts and workflows; this file keeps the ownership and safety judgment.

## Ownership and configuration

The proof identity is a dedicated credential held in the team password store, with environment variables only as a local-development fallback. It needs exactly the scopes the proofs use, no broader production convenience scope. Treat it as production authority: never print it, commit it, or reuse a customer or personal tenant for proof traffic.

Proof Spaces belong on the Chalk SFU media plane unless a proof explicitly tests another plane. That keeps the default evidence aligned with the media system production actually uses.

To check one Chalk SFU node, pass `--sfu-node=<node>` (for example `--sfu-node=fra1-a`), or set the "Real call proof" workflow's `sfu_node` input. Every Episode the run starts must then land on that node: the API refuses the Episode when the node is full, draining, guarded or silent, and never moves it to another node. The run reads each Episode's node back when it starts and again at the end, and fails if either differs. No other node is drained or changed. The API accepts a node name only with the operator read token beside the proof's own key; `docs/managed-release.md` says where that token lives.

Overlap is a correctness problem, not just a flake. A proof that cannot acquire its needed capture slot, origin or window must retry or fail honestly rather than racing another proof and attributing the wrong evidence.

## What a proof must show

Every proof answers a user-visible question with primary evidence. For media, passing means media was actually decoded or observed at the receiver, not merely that signaling completed. For lifecycle proofs, passing means the terminal durable state and the client-visible state agree. For artifact proofs, passing means the artifact exists, opens, and contains the expected evidence of the call.

A proof that cannot prove its positive path must fail loudly. Cleanup failure is also failure because leaked production resources change the next run.

## Cancellation and recovery

Cleanup is part of the proof's design. Keys and resources are short-lived, cleanup commands are safe to rerun, and every asynchronous operation has a deadline. The operator must be able to stop a run at any point and know which command removes exactly that run's resources.

Recovery proofs measure time to restored user-visible service, not time to an internal process restart. Report the distinction when a process is healthy before users can hear, see or join again.

## Canaries, latency and load

Canaries are small end-to-end truth, not load tests. When join is measured through both summary paths, keep the distinction visible: admission can succeed before the client-visible join event completes, and confusing the two hides real latency.

Latency budgets are product evidence only when the path being measured is named. A relay, direct UDP, TURN or lobby-dwell result is not interchangeable with another path.

Window-node load proofs prove placement and scale against real capacity constraints. Standing capacity used by a proof is deliberate cost; do not hide it by reusing production capacity that live calls need.

## Webhooks and hosted integrators

One-time webhook endpoint proofs create the endpoint, record exactly what was created, prove delivery, and undo it in the same lane. A failure leaves enough information to remove the endpoint manually.

Webhooks reach a proof through our own catcher, a Cloudflare Worker in `webhook-catcher/`. It keeps the exact bytes of one run's webhooks in one object, so a stored webhook is always in the next read, and it deletes itself after six hours. Its address is a secret: `webhook-catcher/deploy <address file>` deploys or updates it, checks it and writes the address to that file only. Never put the address in the repository, a log or a report.

Hosted integrator proofs are manual because they include a real third-party account's consent and admin state. Do not automate away a step whose risk is account mutation outside Chalk.

## Evidence

Every run writes one local evidence directory and never edits production data outside its disposable tenant and resources. The report is evidence for the run, not authority about production health by itself. When evidence and exit status disagree, the proof is broken.
