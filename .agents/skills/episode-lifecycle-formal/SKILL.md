---
name: episode-lifecycle-formal
description: 'Model-check the Episode lifecycle and admission with TLA+. Use when a change touches how an Episode ends (host End, maximum duration, deadline changes), how joins, knock admissions or Leaves behave around an end, the DeadlineScheduler, or the end path in apps/sync external_operation_finalizer.ex, external_operation_planner.ex, lifecycle.ex, or episode_control.go and episode_lifecycle_create.go in apps/api, when CI''s "Episode lifecycle model" check fails, or to prove an Episode end bug.'
---

# Episode lifecycle and admission model

An Episode ends when a host presses End, the maximum duration passes or a deadline changes, each in its own Postgres transactions that a join, a knock decision or a Leave can land between. The model checks that an ended Episode leaves nobody live and nothing pending, and that a passed deadline always ends it.

```sh
tools/formal/episode-lifecycle/run.sh
```

To see whether a change touches the model, diff the covered paths from the sync commit, the last commit at which the model was confirmed to match the code:

```sh
git diff --stat 98385cafd771ec4ea6d0cbd876eb5e4cdc43c7e1 -- $(node tools/formal/select-models.mjs --paths episode-lifecycle)
```

Read any changed function against the model action that names it.

- `tools/formal/episode-lifecycle/EpisodeLifecycle.tla`: the rules and actions, each with a plain sentence. `tools/formal/episode-lifecycle/anchors` ties the actions to the code.
- `tools/formal/episode-lifecycle/README.md`: which functions each action covers, the findings, how to replay a path and what the model leaves out.
- `tools/formal/README.md`: how to read a failure, change a model and move the sync commit.
