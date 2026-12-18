---
name: sfu-publication-lifecycle-formal
description: 'Model-check the SFUClient local publication lifecycle with TLA+: pending, confirmed, held, retiring and retired across reconnect, connection replacement, user pause/resume and stop(). Use when a change touches sdks/typescript/client/src/media/client.ts publication lifecycle fields, LocalPublicationLedger.markRetiring, #holdOwnedPublication or LocalPublicationLedger.reusable, when the "SFU publication lifecycle model" CI check fails, or to prove a stop-wins or pause/resume ordering bug.'
---

# SFU publication lifecycle model

The model follows one local publication through `pending`, `confirmed`, `held`, `retiring` and `retired`. It checks that a source has at most one live publication, that a pause keeps its handle, and that a late SFU response or a reconnect never revives a publication that was asked to stop.

```sh
tools/formal/sfu-publication-lifecycle/run.sh
```

To see whether a change touches covered code:

```sh
git diff --stat <coverage commit> -- $(node tools/formal/select-models.mjs --paths sfu-publication-lifecycle)
```

- `tools/formal/sfu-publication-lifecycle/SfuPublicationLifecycle.tla`: the rules and actions. `tools/formal/sfu-publication-lifecycle/anchors` ties them to the code.
- `tools/formal/sfu-publication-lifecycle/README.md`: what each state means.
- `tools/formal/README.md`: how to read a failure and change a model.
