import { createChalkChatFileHttpTransport, createSpaceClient, type SpaceClient, type SpaceSnapshot } from "@q9labsai/chalk-client";
import { createSpaceClientForPlatform } from "@q9labsai/chalk-client/effect";
import { Chalk } from "@q9labsai/chalk-react";
import type { PreviewClientCommand } from "@q9labsai/chalk-react/preview";
import { createRoot } from "react-dom/client";
import { ToastLayeringFixture } from "./toast-layering";

import { bindFixtureMediaClient, FixtureMediaClient } from "./media-client";
import { fixtureClock, fixtureMediaDevices, resourceCounts, interruptMicrophone, peerStates } from "./resource-ledger";
import { fixtureFocusCommands } from "./focus-commands";
import { bindFixtureSyncClient, FixtureSyncClient } from "./sync-client";

type Harness = {
  readonly join: SpaceClient["join"];
  readonly leave: SpaceClient["leave"];
  readonly dispose: SpaceClient["dispose"];
  readonly setCameraEnabled: SpaceClient["media"]["setCameraEnabled"];
  readonly setMicrophoneEnabled: SpaceClient["media"]["setMicrophoneEnabled"];
  readonly startScreenShare: () => Promise<void>;
  readonly stopScreenShare: () => Promise<void>;
  readonly removeParticipant: SpaceClient["participants"]["remove"];
  readonly sendReaction: SpaceClient["reactions"]["send"];
  readonly sendChatMessage: SpaceClient["chat"]["send"];
  readonly requestUnmute: (participantId: string) => ReturnType<SpaceClient["participants"]["requestMedia"]>;
  readonly requestStartCamera: (participantId: string) => ReturnType<SpaceClient["participants"]["requestMedia"]>;
  readonly declineMediaRequest: SpaceClient["media"]["declineRequest"];
  readonly setHandRaised: (raised: boolean) => Promise<void>;
  readonly setDisplayName: SpaceClient["participants"]["renameSelf"];
  readonly snapshot: () => ReturnType<typeof publicSnapshot>;
  readonly resources: typeof resourceCounts;
  readonly peerStates: typeof peerStates;
  readonly accessReasons: () => readonly string[];
  readonly agreementSnapshot: () => SpaceSnapshot;
  readonly interruptMicrophone: typeof interruptMicrophone;
  readonly connectionHistory: () => readonly string[];
  readonly connectionErrorHistory: () => readonly string[];
  readonly previewCommandContract?: PreviewClientCommand;
};

declare global {
  interface Window {
    __chalk?: Harness;
  }
}

const accessReasons: string[] = [];
const socketBaseURL = location.origin.replace(/^http/u, "ws");
const fixtureUser = new URL(location.href).searchParams.get("fixtureUser");
const createFixtureSpaceClient: typeof createSpaceClient = (options) =>
  createSpaceClientForPlatform(options, {
    apiBaseUrl: location.origin,
    syncUrl: `${socketBaseURL}/sync`,
    dependencies: {
      clock: fixtureClock,
      mediaDevices: fixtureMediaDevices,
      createMediaClient: (input) => bindFixtureMediaClient(new FixtureMediaClient(`${socketBaseURL}/media`, input)),
      createSyncClient: (input) => ({ ...bindFixtureSyncClient(new FixtureSyncClient(`${socketBaseURL}/sync`, input)), ...fixtureFocusCommands }),
      createChatFileTransport: (input) => createChalkChatFileHttpTransport({ baseUrl: location.origin, token: input.token }),
    },
  });

const client = createFixtureSpaceClient({
  space: "fixture-space",
  baseUrl: location.origin,
  getAccess: async (context) => {
    accessReasons.push(context.reason);
    const accessURL = fixtureUser ? `/api/chalk/access?fixtureUser=${encodeURIComponent(fixtureUser)}` : "/api/chalk/access";
    // Hand the SDK the Response itself, as the public contract allows, so it reads the API's error codes (409 superseded).
    return fetch(accessURL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(context),
    });
  },
});

function installHarness(nextClient: SpaceClient): void {
  const history: string[] = [];
  const errors: string[] = [];
  function recordChange(items: string[], value: string): void {
    if (items.at(-1) !== value) items.push(value);
  }
  nextClient.subscribe(() => {
    const connection = nextClient.getSnapshot().connection;
    const status = connection.status;
    recordChange(history, status);
    const code = connection.lastError?.code;
    if (code) recordChange(errors, code);
  });
  window.__chalk = {
    connectionHistory: () => history,
    connectionErrorHistory: () => errors,
    agreementSnapshot: () => nextClient.getSnapshot(),
    interruptMicrophone,
    join: () => joinFromHarness(nextClient),
    leave: nextClient.leave,
    dispose: () => nextClient.dispose(),
    setCameraEnabled: nextClient.media.setCameraEnabled,
    setMicrophoneEnabled: nextClient.media.setMicrophoneEnabled,
    startScreenShare: () => nextClient.media.setScreenShareEnabled(true),
    stopScreenShare: () => nextClient.media.setScreenShareEnabled(false),
    removeParticipant: nextClient.participants.remove,
    sendReaction: nextClient.reactions.send,
    sendChatMessage: nextClient.chat.send,
    requestUnmute: (participantId) => nextClient.participants.requestMedia(participantId, "microphone"),
    requestStartCamera: (participantId) => nextClient.participants.requestMedia(participantId, "camera"),
    declineMediaRequest: nextClient.media.declineRequest,
    setHandRaised: (raised) => (raised ? nextClient.participants.raiseHand() : nextClient.participants.lowerHand()),
    setDisplayName: nextClient.participants.renameSelf,
    snapshot: () => publicSnapshot(nextClient.getSnapshot()),
    resources: resourceCounts,
    peerStates,
    accessReasons: () => accessReasons,
  };
}

type HarnessConnection = SpaceSnapshot["connection"];
type JoinAction = (nextClient: SpaceClient, connection: HarnessConnection) => Promise<void>;

const joinActions: Partial<Record<HarnessConnection["status"], JoinAction>> = {
  live: async () => {},
  reconnecting: async () => {},
  joining: (nextClient) => waitForJoin(nextClient),
  failed: (_nextClient, connection) => failJoin(connection.lastError),
};

/** Joins enter muted with the camera off; the journey proves media flows, so it turns both on as an app would. */
const devicesOn = { microphone: true, camera: true } as const;

async function joinFromHarness(nextClient: SpaceClient): Promise<void> {
  const connection = nextClient.getSnapshot().connection;
  const action = joinActions[connection.status];
  if (action) return action(nextClient, connection);
  await nextClient.join(devicesOn);
}

async function failJoin(lastError: HarnessConnection["lastError"]): Promise<void> {
  throw lastError ?? new Error("The Space could not be joined");
}

function waitForJoin(nextClient: SpaceClient): Promise<void> {
  return new Promise((resolveJoin, rejectJoin) => {
    let unsubscribe: (() => void) | undefined;
    const finish = () => {
      const { connection } = nextClient.getSnapshot();
      if (connection.status === "joining") return;
      unsubscribe?.();
      settleJoin(connection, resolveJoin, rejectJoin);
    };
    unsubscribe = nextClient.subscribe(finish);
    finish();
  });
}

function settleJoin(connection: HarnessConnection, resolveJoin: () => void, rejectJoin: (error: unknown) => void): void {
  if (connection.status === "live" || connection.status === "reconnecting") resolveJoin();
  else rejectJoin(connection.lastError ?? new Error("The Space could not be joined"));
}

installHarness(client);

createRoot(document.getElementById("root")!).render(
  new URL(location.href).searchParams.get("fixture") === "toast-layering" ? (
    <ToastLayeringFixture />
  ) : (
    <Chalk client={client} defaults={devicesOn} displayName={fixtureUser ?? "Packed user"} spaceName="Packed SDK consumer" features={{ chat: true, participants: true, screenShare: true, reactions: true, handRaise: true }} />
  ),
);

function publicSnapshot(snapshot: SpaceSnapshot) {
  return {
    state: snapshot.connection.status,
    connection: snapshot.connection,
    participants: snapshot.participants.roster.map((participant) => participant.participantId),
    localMedia: Object.fromEntries(Object.entries(snapshot.media.local).map(([source, media]) => [source, { state: media.state, readyState: media.track?.readyState ?? null }])),
    remoteMedia: snapshot.media.remote.map((media) => ({ participantId: media.participantId, source: media.source, readyState: media.track.readyState })),
    reactions: snapshot.reactions.active,
    chat: snapshot.chat,
    incomingMediaRequests: snapshot.media.incomingRequests,
    failure: snapshot.connection.lastError,
  };
}
