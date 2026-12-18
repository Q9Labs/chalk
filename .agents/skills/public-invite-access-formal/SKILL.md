---
name: public-invite-access-formal
description: 'Model-check the public invite, arrival and access grants in the Go API with TLA+. Use when a change touches the public invite (rotate, enable, disable), arrival creation or state transitions, the knock admission request and the host decision, open-Space joins, the Sync token issue SQL, Leave or refresh of a public guest, or the auto Space lifecycle worker (publicinvites/, publicinviteapp/, postgres public_invites.go, public_episode_admission.go, episode_public_join.go), when CI''s "Public invite access model" check fails, or to prove an invite or admission ordering bug.'
---

# Public invite access model

A public invite lets a stranger into a Space, so this is a security boundary. The model checks that only a guest on a valid invite is admitted and keeps access, in every order that a rotation, a host decision, an Episode end, a Leave or a refresh can land in.

```sh
tools/formal/public-invite-access/run.sh
```

To see whether a change touches the model, diff the covered paths from the sync commit, the last commit at which the model was confirmed to match the code:

```sh
git diff --stat e1814ad6e012e33d3966b6da6a2fadafbb18a25b -- $(node tools/formal/select-models.mjs --paths public-invite-access)
```

Read any changed function against the model action that names it.

- `tools/formal/public-invite-access/PublicInviteAccess.tla`: the rules and actions, each with a plain sentence. `tools/formal/public-invite-access/anchors` ties the actions to the code.
- `tools/formal/public-invite-access/README.md`: which functions each action covers, the findings, how to replay a path and what the model leaves out.
- `tools/formal/README.md`: how to read a failure, change a model and move the sync commit.
