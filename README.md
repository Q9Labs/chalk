# Chalk

Chalk is an open-source monorepo for low-latency real-time collaboration and communication with the Chalk SFU. A Space is the durable place where Users and Agents participate; each bounded run is an Episode that can leave Recording and Transcript artifacts. The repository contains the Go control-plane API, Elixir SyncEngine, TypeScript/React/React Native SDKs, first-party web and mobile surfaces, reusable whiteboard/UI packages, and supporting infrastructure.

## Project documents

- [Theory](theory.md) — intent, product model and boundaries.
- [Tracker](tracker-human.md) — outcomes and remaining work.
- [tracker.yaml](tracker.yaml) — the only editable outcome inventory.
- [Design](design.md) — visual system and Google Stitch generation guidance.

## Development

Install Git, Node.js, pnpm, and Docker Desktop, OrbStack, or Docker Engine. API, Sync, Postgres, and Redis run in containers on macOS, Linux, and Windows. Go, Elixir/Erlang, and OpenSSL are not host prerequisites.

Follow [Run Chalk locally](docs/getting-started.md) for OS-specific setup, the non-production SFU credential, Android, tests, and the PR workflow.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Wait for `Chalk dev ready`, then open the printed web URL. Use `pnpm dev --profile android` to add Metro. Inspect the stack with `pnpm dev:doctor`, `pnpm dev:smoke`, and `pnpm dev:logs`. Stop it with `pnpm dev:stop`, or remove its local runtime data with `pnpm dev:down`.

Run `pnpm gate` before submitting a change. Open a draft PR, finish checks and self-review, then check the ready cap before marking it ready. See [gate operations](scripts/gates/README.md).

## Working in this repo

This repo is public: keep production identifiers, customer details, private runbooks, and raw debug artifacts out of Git. Put shared behavior in packages first, then wire it into apps; don't fix SDK behavior only in a demo.

- Code stays where it is; use the [feature map](features.json) to find a capability's paths. Look up a feature with `node scripts/gates/feature-map.mjs --feature recording` or a path with `node scripts/gates/feature-map.mjs --path <file>`.
- The Go API keeps domain logic and public `/v1` routes under `apps/api/internal`; operational routes such as `/healthz` stay unversioned. Keep media and sync providers behind their ports and adapters. For API changes, use the [route workflow](apps/api/docs/route-workflow.md), and [database workflow](apps/api/docs/database-workflow.md) as relevant. Database removals must keep the previous release runnable.
- The Elixir Sync server uses Postgres as the durable authority; local coordinators, queues, presence, and SDK replicas are disposable. Preserve the tenant-and-Episode authority and transaction boundaries, bound retained work and data, and treat socket loss as presence rather than a durable lifecycle event. Protocol v1 is the production surface. Read the [Sync README](apps/sync/README.md) before changing its protocol, lifecycle, or deployment behavior.
- After changing a contract, route, migration, or other generator input, run `pnpm run regen`. Use `pnpm run check:generated` to find stale output. See [contract codegen](docs/contract-codegen.md).
- For observability or service-monitoring changes, follow [observability](docs/observability.md). Preserve journey and trace context, keep sensitive data out of telemetry, and update the journey ledger and observability proof when a user-visible lifecycle changes.
- When production breaks, restore service first by the [incident runbook](docs/operators/incident.md): rollback or fix forward, the hotfix workflow, and the kill switches.

Use the relevant checks for the change. Run heavy Linux checks on Instabox at `box run`'s default size of 2x4, which costs half of 4x8 and fits the gates through `scripts/gates/instabox-run.sh` (it adds a swap file); use `--size 4x8` only for a run that ran out of memory there. [gate operations](scripts/gates/README.md) covers the full gate, API and Sync gates, setup, and the commit hook.

Batch related changes into one pull request and open it as a draft while iterating: the Gate, Mobile CI, and Release contracts run nothing on a draft (a few path-triggered workflows still do). Run the relevant checks yourself (Instabox for heavy ones), finish review, then mark it ready once: every push to a ready pull request reruns the Gate at about 60 runner-minutes.

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).

## Tracker workflow

Edit `tracker.yaml`, then run `pnpm generate:tracker`. `pnpm check:tracker`
validates states, priorities, sizes, source references and generated-view freshness
as part of the canonical gate.

Do not edit the generated Markdown view.
