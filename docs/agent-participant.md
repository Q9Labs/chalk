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
a Tenant API key. A browser/session credential that sends `agent` is rejected
with `identity.kind_forbidden`. Display names and client media or Sync
connections cannot change it. An agent admission must use an external identity
(`identity_external_id`) so the person or service represented by the Agent
remains tenant-scoped and idempotent.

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
