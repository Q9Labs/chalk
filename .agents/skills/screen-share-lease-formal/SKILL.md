---
name: screen-share-lease-formal
description: 'Model-check the screen-share lease with TLA+. Use when a change touches ScreenShareLease (acquire, renew, release), the lease handling or media observation cursor in live/episode.ex, the coordinator''s live reconcile interval, or the lease timings in apps/sync, when CI''s "Screen-share lease model" check fails, or to prove a screen-share lease bug.'
---

# Screen-share lease model

One Episode allows one screen share at a time, held by a lease that `Live.Episode` acquires, renews and releases as it follows the media plane. The model checks that no live lease is stolen, that only an authorised person holds one and that a new share gets a full lease.

```sh
tools/formal/screen-share-lease/run.sh
```

To see whether a change touches the model, diff the covered paths from the sync commit, the last commit at which the model was confirmed to match the code:

```sh
git diff --stat 98385cafd771ec4ea6d0cbd876eb5e4cdc43c7e1 -- $(node tools/formal/select-models.mjs --paths screen-share-lease)
```

Read any changed function against the model action that names it.

- `tools/formal/screen-share-lease/ScreenShareLease.tla`: the rules and actions, each with a plain sentence. `tools/formal/screen-share-lease/anchors` ties the actions to the code.
- `tools/formal/screen-share-lease/README.md`: which functions each action covers, the findings, how to replay a path and what the model leaves out.
- `tools/formal/README.md`: how to read a failure, change a model and move the sync commit.
