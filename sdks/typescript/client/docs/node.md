# Node platform

`@q9labsai/chalk-client/node` lets a plain Node process join a Space through the ordinary `SpaceClient`. The SDK supplies the call composition; the application supplies a WebRTC implementation through `NodeWebRTC`. The package does not bundle a native WebRTC dependency.

```ts
import { createNodeSpaceClient } from "@q9labsai/chalk-client/node";

const { client, microphone } = createNodeSpaceClient(
  {
    space: "design-review",
    getAccess: (request) => issueAgentAccess(request),
  },
  { webrtc },
);

await client.join({ displayName: "Notes agent", microphone: false });
await client.media.setMicrophoneEnabled(true);
microphone.write({
  samples: pcmSamples,
  sampleRate: 48000,
  channels: 1,
  timestampMs: performance.now(),
});
await client.close();
```

`createNodeSpaceClient` returns the normal `SpaceClient` as `client` and the precreated audio source as `microphone`. The microphone is the only local capture device: each capture takes a new track from the source with `createTrack()`, and turning the microphone off ends that track the way a browser ends a capture, while the source keeps accepting PCM. A track is published only while the microphone is enabled; joining with `microphone: false` creates no microphone publication. `close()` and `dispose()` close the audio source after the client releases the call.

`NodePlatform.webrtc` supplies four pieces:

- `createPeerConnection(configuration)` creates the peer connection. Set `supportsCandidatePool` false when the implementation rejects `iceCandidatePoolSize`; Chalk then omits that browser hint.
- `createAudioSource()` returns one source for the whole call. `createTrack()` makes a new track on it, and `write(frame)` accepts mono PCM as signed 16-bit samples with a millisecond timestamp.
- `createAudioSink(track)` decodes a remote audio track into PCM frames for speech recognition or recording.
- `onRemoteTrack` receives each remote track with its participant ID, publication ID and media source. The track can be microphone, camera, screen or screen-audio media.

The platform is audio-only in this release. Camera and screen capture reject as unsupported, remote video tiles stay hidden, and the whiteboard is disabled. Sync treats the process as always active and online, and offline actions stay in memory. The process does not use `window`, `document` or `localStorage`; Node 22 or later supplies the `WebSocket`, `crypto` and `performance` globals it needs.

The same client shows cards and sends private messages through `client.agents`. `spaceClientAgentTools(client)` wraps them as tools for a managed voice agent; a worker that needs only cards can skip media and use `syncClientAgentTools` on a `createV1SyncClient` connection authorised by `participants.issueSyncToken`. [The Agent design](../../../../docs/agent-participant.md#cards-and-private-messages) lists the tools.

This entry point is transport and media plumbing, not an agent runtime. Admission, token renewal, speech recognition, model calls, synthesis and voice-activity decisions belong to the service that owns the process.
