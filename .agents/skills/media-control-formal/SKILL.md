---
name: media-control-formal
description: 'Model-check media on/off control with TLA+: the device, Sync and the SFU keep one microphone, camera or screen share on or off over lossy networks, and a heal model for listeners. Use when a change touches sdks/typescript/client/src/space-client/media-controller.ts (offDebt, failed or pending media revisions, resend after reconnect), when the "Media control model" CI check fails, or to prove an on/off ordering bug.'
---

# Media on/off control model

One participant turns a microphone, camera or screen share on or off while the device, Sync and the SFU each hold a part of that decision over a lossy network. `MediaControl.tla` checks that an off always wins and is never lost; `MediaHeal.tla` checks that every listener eventually hears a publisher who stays on.

```sh
tools/formal/media-control/run.sh
```

The full run takes about 15 minutes, and row names as arguments run only those rows. To see whether a change touches the model, diff the covered paths from the sync commit:

```sh
git diff --stat 941d5710deeddb444ef904519bf2a792f608fd36 -- $(node tools/formal/select-models.mjs --paths media-control)
```

This model has no `anchors` file, so read any change to how an off is sent, settled or resent against the model yourself.

- `tools/formal/media-control/MediaControl.tla` and `tools/formal/media-control/MediaHeal.tla`: the rules and actions.
- `tools/formal/media-control/README.md`: the property table, covered functions, CI subset, replay, how to read a failure and what the model leaves out.
