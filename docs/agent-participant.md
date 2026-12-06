# An Agent that joins a call

Decision: an Agent that listens and speaks in a live Episode is a headless SDK
client in its own worker service, admitted through the normal admission path. It
is not the recorder. The TypeScript client SDK now has a supported Node platform for this worker.

An Agent is the identity kind in [GLOSSARY.md](../GLOSSARY.md): a full peer of a
User with the same lifecycle and media rights. Bot, Assistant and AI are not
domain nouns.

## Admission identity kind

Admission accepts `identity_kind` as `user` or `agent`, defaulting to `user`.
Only a trusted backend credential can set it to `agent`: a service principal or
a Tenant API key. Admission reads the stored kind of an identity it names, so a
browser/session credential that sends `agent`, or names an existing Agent's
`identity_id`, is rejected with `identity.kind_forbidden`. Display names and
client media or Sync connections cannot change it. An agent admission with
`identity_kind` must use an external identity (`identity_external_id`) so the
person or service represented by the Agent remains tenant-scoped and idempotent.

Re-admitting the same external identity with the same kind keeps the normal
idempotent admission semantics. Re-admitting it with a different kind is
rejected with `identity.kind_conflict`; create a distinct external identity
instead of changing what an existing identity is.

## Why not the recorder

The recorder (`apps/api/cmd/recorder-capture`) only pulls tracks. The capture
plane has no publish operation, it is not a roster participant, it needs an
active recording (so every participant would be recorded to give the Agent ears),
and its transcript arrives after the call. Keep it for post-call transcripts that
an MCP client reads with `inspect_transcripts`.

## Why a headless SDK client

- Admission already accepts an identity (`identity_id` or
  `identity_external_id`) with a role, so an Agent can be admitted like anyone.
- `@q9labsai/chalk-client/node` composes the client without browser globals. The
  worker supplies `NodeWebRTC`; the SDK does not bundle a native WebRTC library.
- It hears remote audio in real time. `onRemoteTrack` carries participant,
  publication and source metadata, and remote video tiles stay hidden by default.
- It speaks by writing PCM to the `NodeAudioSource`; that source's track is
  published only while the microphone is enabled. Sync messages use the ordinary
  participant surface. The managed voice agent owns the speech interaction.

The MCP server can hand out the credentials (`chalk_control_call`, see
[the MCP guide](mcp.md)) but cannot be the participant: a model in a chat loop
cannot hold a WebRTC or Sync connection. A separate worker holds the tenant API
key, calls the admission steps, renews the five-minute tokens, connects a managed
voice agent and leaves when the Episode ends or an idle limit passes. The worker
should expose narrowly scoped tools to the managed agent while keeping Chalk
credentials out of the model context.

## Node worker platform

The SDK platform contract is in [the Node guide](../sdks/typescript/client/docs/node.md).
The worker still owns the remaining agent runtime: admission, token renewal,
the managed voice agent integration (such as Ultravox or Cartesia), resource
limits, and the decision to leave. The managed agent provides speech recognition,
model inference, synthesis, and voice-activity handling; Chalk does not build a
cascaded speech pipeline. A future agent package can build on the platform
without reaching into SDK internals.

## Cards and private messages

The Agent is a managed voice agent (Ultravox, Cartesia or similar), not a
speech pipeline Chalk runs. Besides speaking, it can put structured cards in
the call and message one person privately. Sync's `agents` extension carries
both; the TypeScript SDK exposes them as `client.agents` and the `agents`
snapshot slice, and the web and React Native call UIs render them in their own
column beside the Stage (or a band above the controls on narrow screens), so
cards never cover tiles, names or controls.

- **Cards.** A card is a title, blocks (text, a list, code, a countdown) and at
  most one set of inputs (choices, a short text field or a rating) with up to
  three actions. A null audience shows it to everyone; a list of participant
  ids shows it only to them. Each change is a new revision, so a late joiner
  gets the open cards in the snapshot Sync sends after its welcome.
- **Answers.** A response goes only to the card's sender and the person who
  answered. Nobody else sees an individual answer; to show totals the Agent
  sends a new revision, which is what `close_card` does for a poll. A card's
  answers are the answers to its last open revision: an open replacement asks
  afresh and drops the earlier answers, and a close keeps them as the result.
  After a reconnect the Agent gets every answer to every card, with any that
  don't fit the snapshot frame following it as response frames.
- **Entry.** Cards never gate joining the call. Sync sends the cards snapshot
  after the welcome, and if it can't read the cards it keeps the person in the
  call and retries every two seconds.
- **The Agent's seat.** Only a backend credential (a Tenant API key or a
  service) can admit an Agent or get any credential for its seat (a Sync token
  or an access grant), so nobody with Episode access can post cards as the
  Agent or read its private messages.
- **Private messages.** A message between one person and one Agent reaches only
  those two participants. It is not shared chat, so the host, chat exports, the
  chat API and webhooks never see it, and it is deleted with the Episode's
  history.

The model drives this through narrow tools, never a Chalk credential. The SDK
ships them: `agentTools`, with `spaceClientAgentTools(client)` for a worker that
joined with `@q9labsai/chalk-client/node`, or `syncClientAgentTools(sync)` for a
worker that holds only a Sync connection (cards need no media). Each tool has a
name, a description and a JSON Schema for its arguments, and `call(name, args)`
validates model output before it reaches Sync:

| Tool                   | What it does                                                                   |
| ---------------------- | ------------------------------------------------------------------------------ |
| `list_participants`    | Names and participant ids, to address a card or message.                       |
| `show_card`            | Shows or replaces a card: text, a list, and a choice, text or rating question. |
| `card_answers`         | Each person's answer and, for a choice question, the totals.                   |
| `close_card`           | Closes a card and, by default, adds the totals for everyone.                   |
| `send_private_message` | A message only one person sees.                                                |
| `private_messages`     | The private conversation so far, including replies.                            |

The worker serves them over HTTP (`POST /tools/<name>` with the JSON arguments)
and registers each definition with the managed agent: an Ultravox temporary tool
with an `http` implementation and body parameters, or a Cartesia agent tool that
calls the same URL. `tests/agent-cards.e2e.ts` runs this whole path against a
real local stack: an Agent admitted with `identityKind: "agent"`, a Sync-only
connection from `participants.issueSyncToken`, and the tools called over HTTP
while three browsers watch.

## Risks and the limits that answer them

1. **Credentials in the model's context.** The worker, not the model, calls the
   admission routes.
2. **Prompt injection from the call.** Transcripts and chat are untrusted text.
   Agent tools stay read-only unless a human grants more.
3. **Surprise.** People must see an Agent is present: a visible name and a role
   that cannot record, remove people or change settings. The role is the limit,
   because an Agent has User rights by default.
4. **Cost without a ceiling.** Cap Agent duration per Episode, leave when idle, and
   allow one Agent per Episode at first. It counts toward the Episode's active
   participant cap.
5. **Talking over people.** The Agent needs voice activity detection and must stop
   when a person starts. This needs a real call to judge.
6. **Audit.** Admission already logs `mcp.call_credentials.requested`. The worker
   logs its own join and leave with the same Episode and identity ids. Server-side
   SDK clients have no session id yet, so the worker needs its own before its
   calls can be followed ([observability](observability.md)).

## Diagnostics are write-only

The problem-report and telemetry routes need a participant
media token and are not stored per tenant, so an MCP tool has nothing to read. A
read surface needs a storage decision first (a tenant-keyed Postgres table with
short retention gives isolation; logs give none), then redaction, a derived
`diagnostics:read` permission and a bounded `inspect_diagnostics` view.
