---
name: sync-entry-leave-formal
description: 'Model-check Sync entry admission and Leave ordering with TLA+. Use when a change touches entry generations, Leave acceptance, Leave deferral or supersede, or the local-lane Leave consumer in apps/sync (join_seats.ex, external_operation_planner.ex, external_operation_finalizer.ex, external_operation_consumer.ex, lifecycle.ex, external_operation_claims.ex), when CI''s "Sync entry and Leave model" check fails, or to prove a Leave ordering bug.'
---

# Sync entry and Leave ordering model

One person can have several sockets in an Episode, and only the newest confirmed entry may Leave. The model checks that a Leave from an old tab never removes the person, and that every accepted Leave ends.

```sh
tools/formal/sync-entry-leave/run.sh
```

To see whether a change touches the model, diff the covered paths from the sync commit, the last commit at which the model was confirmed to match the code:

```sh
git diff --stat 6e82e8f40a65c8d8d4c60daa2922cb6a65faa734 -- $(node tools/formal/select-models.mjs --paths sync-entry-leave)
```

Read any changed function against the model action that names it.

- `tools/formal/sync-entry-leave/EntryLeave.tla`: the rules and actions, each with a plain sentence. `tools/formal/sync-entry-leave/anchors` ties the actions to the code.
- `tools/formal/sync-entry-leave/README.md`: which functions each action covers, the findings, how to replay a path and what the model leaves out.
- `tools/formal/README.md`: how to read a failure, change a model and move the sync commit.
