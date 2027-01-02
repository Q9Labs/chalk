---
name: external-operations-formal
description: 'Model-check the Sync external-operation queue with TLA+. Use when a change touches role transitions (role_transition_source_stop), publication grants or fences, remove_participant or end-Episode operations, the operation claim query, or the provider-lane consumer in apps/sync (external_operation_consumer.ex, external_operation_finalizer.ex, publication_grants.ex, role_transition_planner.ex, role_transition_settlement.ex, external_operation_claims.ex), when CI''s "Sync external-operation model" check fails, or to prove a bug where a person keeps publishing after a host took it away.'
---

# Sync external-operation queue model

When a host removes someone, ends an Episode or takes publishAudio away, Sync queues an operation and a consumer on some node tells the SFU to switch the source off. The model checks that nobody keeps publishing afterwards, and that a removed person is left with no SFU session, whatever order the grants, claims, crashes and late answers land in.

```sh
tools/formal/external-operations/run.sh
```

To see whether a change touches the model, diff the covered paths from the sync commit, the last commit at which the model was confirmed to match the code:

```sh
git diff --stat 99ed21f87b1b6f1aac3b216980223ac614866810 -- $(node tools/formal/select-models.mjs --paths external-operations)
```

Read any changed function against the model action that names it.

- `tools/formal/external-operations/ExternalOperations.tla`: the rules and actions, each with a plain sentence. `tools/formal/external-operations/anchors` ties the actions to the code.
- `tools/formal/external-operations/README.md`: which functions each action covers, the findings, how to replay a path and what the model leaves out.
- `tools/formal/README.md`: how to read a failure, change a model and move the sync commit.
