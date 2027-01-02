---
name: client-recovery-formal
description: 'Model-check the SDK connection lifecycle with TLA+: join, Sync and media recovery, access refresh, terminal frames and Leave. Use when a change touches sdks/typescript/client/src/connection/lifecycle.ts (recover, recoveryPlan, recoveryExhausted, mediaCarriesCall, finishRecovery, performLeave, refreshAccess, settleTerminalSnapshot), access/manager.ts or the Sync client phases in sync/v1-client.ts, when CI''s "Client connection recovery model" check fails, or to prove a reconnect ordering bug.'
---

# Client connection and recovery model

A Chalk client keeps two links alive, Sync and media, and either can drop while the person presses Leave, the server ends the call or the access grant ages. The model keeps the lifecycle's actor queue in order and checks that every ordering ends live, failed or left, and that a Leave is never undone.

```sh
tools/formal/client-recovery/run.sh
```

To see whether a change touches the model, diff the covered paths from the sync commit, the last commit at which the model was confirmed to match the code:

```sh
git diff --stat 47c7b000cd4ce85df6d869116f2d1022f5a17737 -- $(node tools/formal/select-models.mjs --paths client-recovery)
```

Read any changed function against the model action that names it.

- `tools/formal/client-recovery/ClientRecovery.tla`: the rules and actions, each with a plain sentence. `tools/formal/client-recovery/anchors` ties the actions to the code.
- `tools/formal/client-recovery/README.md`: which functions each action covers, the findings, how to replay a path and what the model leaves out.
- `tools/formal/README.md`: how to read a failure, change a model and move the sync commit.
