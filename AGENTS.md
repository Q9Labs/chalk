# Chalk

An open-source platform for real-time collaboration: a Go API (`apps/api`), an Elixir sync server (`apps/sync`), web and mobile apps (`apps/web`, `apps/mobile`), SDKs (`sdks/`) and shared packages (`packages/`).

Run `pnpm gate` before you hand back.

- `pnpm gate` checks what you changed since `origin/master`; `pnpm gate --files <path>` checks only the files you name.
- `GATE_LANE_CONCURRENCY` sets how many lanes run at once. It defaults to your machine's size.
- Never commit a throwaway probe workflow. Run the probe through `workflow_dispatch` on a workflow that already exists.
