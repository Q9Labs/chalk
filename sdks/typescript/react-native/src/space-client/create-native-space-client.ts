import {
  AsyncStorageV1PendingTargetStore,
  SFUClient,
  createChalkChatFileHttpTransport,
  createChalkWhiteboardV1Client,
  createChalkWhiteboardV1FileDownloadTransport,
  createDirectFirstWebSocketFactory,
  createSFUHTTPTransport,
  createReactNativeSyncLifecycle,
  createReactNativeWebSocketFactory,
  createV1SyncClient,
  mediaBootstrap,
  TelemetryOutbox,
  clientBuild,
  setClientBuild,
  setSessionSource,
  type GetAccess,
  type ReactNativeWebSocketConstructor,
  type ReactNativeAsyncStorage,
} from "@q9labsai/chalk-client";
import { apiUrls, createSpaceClientForPlatform, DEFAULT_API_BASE_URL, defaultSyncUrl, type SpaceClientPlatform } from "@q9labsai/chalk-client/effect";
import type { SpaceClient } from "@q9labsai/chalk-client";
import { RTCPeerConnection, mediaDevices } from "@cloudflare/react-native-webrtc";
import { AppState, Platform } from "react-native";
import { gateNetworkRestarts, supportsContinualGathering, withContinualGathering } from "../media/continual-gathering";
import { toNativeCaptureError } from "../media/native-capture-error";
import { nativeDeviceKind } from "../platform/device-kind";
import { nativeHostApp, watchNativeNetwork } from "../platform/host-app";
import { createNativeAnnotationCapture } from "../screen-annotation/native-annotation-capture";
import { observeNativeFocus } from "./focus-native";
import { createNativeCallSyncLifecycle } from "./native-call-sync-lifecycle";
import { createNativeSession, type NativeSession } from "./native-session";
import { createNativeTelemetryPlatform } from "./native-telemetry-platform";
import { ensureRandomUUID } from "./random-uuid";
type PlatformDependencies = NonNullable<SpaceClientPlatform["dependencies"]>;
type NativeMediaClient = ReturnType<NonNullable<PlatformDependencies["createMediaClient"]>>;
type MediaFactoryInput = Parameters<NonNullable<PlatformDependencies["createMediaClient"]>>[0];
type SyncFactoryInput = Parameters<NonNullable<PlatformDependencies["createSyncClient"]>>[0];
type ChatFileFactoryInput = Parameters<NonNullable<PlatformDependencies["createChatFileTransport"]>>[0];
type WhiteboardFactoryInput = Parameters<NonNullable<PlatformDependencies["createWhiteboardClient"]>>[0];
export type NativeSpaceClientOptions = {
  readonly space: string;
  readonly getAccess: GetAccess;
  readonly baseUrl?: string;
  readonly syncUrl?: string;
  /** Direct Sync URL tried before `syncUrl`, with fallback. Unset (the default) keeps today's single path. */
  readonly syncDirectUrl?: string;
  readonly whiteboardURL?: string | null;
  readonly microphone?: boolean;
  readonly camera?: boolean;
  readonly syncStartupTimeoutMs?: number;
  readonly storage?: ReactNativeAsyncStorage;
  /** The host app's own version, stamped on this client's telemetry next to the SDK version. Read from the native app when unset. */
  readonly appVersion?: string;
  /** The host app's iOS bundle ID or Android package name, which names it on Chalk's API and Sync logs. Read from the native app when unset. */
  readonly hostAppId?: string;
  /** Calls its listener when the device moves to another network; returns the unsubscribe. Defaults to the SDK's native network path watcher. */
  readonly watchNetwork?: (onChange: () => void) => () => void;
};
let installedSession: NativeSession | undefined;
/** Starts the app's session and attaches it, with the native app's identity, to every Chalk request; call once at launch. Later calls return the same session. */
export function installNativeSession(): NativeSession {
  if (installedSession) return installedSession;
  ensureRandomUUID();
  installedSession = createNativeSession({ appState: AppState, now: () => Date.now() });
  setSessionSource(installedSession.current);
  // Here rather than at client creation: creating and joining a Space send requests before a client exists.
  setClientBuild(nativeHostApp());
  return installedSession;
}
export function createNativeSpaceClient(options: NativeSpaceClientOptions): SpaceClient {
  const session = installNativeSession();
  const { storage } = options;
  const syncDialTimeoutMs = options.syncStartupTimeoutMs ?? 30000;
  const apiBaseURL = options.baseUrl ?? DEFAULT_API_BASE_URL;
  const hostApp = { ...nativeHostApp(), ...(options.hostAppId ? { hostAppId: options.hostAppId } : {}), ...(options.appVersion ? { appVersion: options.appVersion } : {}) };
  setClientBuild(hostApp);
  const syncURL = withClientBuild(options.syncUrl ?? defaultSyncUrl(apiBaseURL));
  const fetch = globalThis.fetch;
  const lifecycle = createReactNativeSyncLifecycle({ appState: AppState });
  const callLifecycle = Platform.OS === "android" || Platform.OS === "ios" ? createNativeCallSyncLifecycle(AppState, () => client) : lifecycle;
  const webSocket = createReactNativeWebSocketFactory(globalThis.WebSocket as unknown as ReactNativeWebSocketConstructor);
  const syncWebSocket = options.syncDirectUrl ? createDirectFirstWebSocketFactory({ directUrl: withClientBuild(options.syncDirectUrl), inner: webSocket }) : webSocket;
  const build = { platform: Platform.OS === "ios" || Platform.OS === "android" ? Platform.OS : "web", ...(hostApp.appVersion ? { app_version: hostApp.appVersion } : {}) } as const;
  const telemetry = new TelemetryOutbox({ platform: createNativeTelemetryPlatform({ appState: AppState, fetch }), endpoint: (tenantId) => apiUrls.telemetry(apiBaseURL, tenantId), build });
  const annotationCapture = createNativeAnnotationCapture();
  const dependencies: PlatformDependencies = {
    telemetry,
    clock: {
      now: () => Date.now(),
      monotonic: () => performance.now(),
      setTimeout: (callback, milliseconds) => globalThis.setTimeout(callback, milliseconds),
      clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
    },
    mediaDevices: {
      getUserMedia: async (constraints) => {
        try {
          return (await mediaDevices.getUserMedia(constraints)) as unknown as globalThis.MediaStream;
        } catch (cause) {
          throw toNativeCaptureError(cause);
        }
      },
      getDisplayMedia: annotationCapture.getDisplayMedia,
      releaseTrack: annotationCapture.releaseTrack,
      verifiedAnnotationCapture: annotationCapture.verifiedAnnotationCapture,
    },
    createMediaClient: (input) => createMediaClient(apiBaseURL, input, fetch, options.watchNetwork ?? watchNativeNetwork),
    createSyncClient: (input) => createSyncClient(syncURL, input, callLifecycle, syncWebSocket, storage, syncDialTimeoutMs),
    createChatFileTransport: (input) => createChatFileTransport(apiBaseURL, input, fetch),
    createWhiteboardClient: options.whiteboardURL === null ? undefined : (input) => createWhiteboardClient(apiBaseURL, options.whiteboardURL ?? whiteboardURL(syncURL), input, fetch, callLifecycle, webSocket, syncDialTimeoutMs),
    subscribeForeground: (listener) => {
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") listener();
      });
      return () => subscription.remove();
    },
  };
  const client: SpaceClient = createSpaceClientForPlatform(
    { space: options.space, getAccess: options.getAccess, baseUrl: apiBaseURL },
    {
      apiBaseUrl: apiBaseURL,
      syncUrl: syncURL,
      whiteboardUrl: options.whiteboardURL,
      dependencies,
      fetch,
      // Keep the 30s native dial allowance, plus time for its replacement.
      syncStartupTimeoutMs: options.syncStartupTimeoutMs ?? 60000,
      initialMicrophoneEnabled: options.microphone,
      initialCameraEnabled: options.camera,
    },
  );
  client.subscribe(() => session.setCallOpen(client, CALL_OPEN_STATUSES.has(client.getSnapshot().connection.status)));
  // A disposed client stops publishing, so a dispose without leave() must clear the open-call mark itself.
  const detachAnnotationCapture = annotationCapture.attach(client);
  const disposeClient = client.dispose;
  return Object.assign(client, {
    dispose: () => {
      detachAnnotationCapture();
      disposeClient.call(client);
      session.setCallOpen(client, false);
    },
  });
}
const CALL_OPEN_STATUSES: ReadonlySet<string> = new Set(["joining", "live", "reconnecting", "leaving"]);
function createMediaClient(apiBaseURL: string, input: MediaFactoryInput, fetch: typeof globalThis.fetch, watchNetwork: (onChange: () => void) => () => void): NativeMediaClient {
  const { subject } = input.access;
  const replaceMediaConnection = input.replaceMediaConnection;
  const bootstrap = mediaBootstrap(input.access.media);
  // The SFU client observes and restarts only the connection it created last.
  let latest: RTCPeerConnection | undefined;
  const continual = supportsContinualGathering();
  const client = new SFUClient({
    bootstrap,
    participantId: subject.participantId,
    transport: createSFUHTTPTransport({
      apiBaseURL,
      credential: input.credential,
      tenantId: subject.tenantId,
      spaceId: subject.spaceId,
      episodeId: subject.episodeId,
      participantId: subject.participantId,
      // The grant decides, so an older API without the capability keeps the per-operation routes.
      fetch,
    }),
    replaceMediaConnection: replaceMediaConnection ? async (observedConnectionId) => mediaBootstrap(await replaceMediaConnection(observedConnectionId)) : undefined,
    // RTKWebRTC's default iOS encoder factory has no simulcast encoder wrapper; a multi-encoding camera can negotiate but send no video.
    cameraSimulcast: Platform.OS !== "ios",
    peerConnectionFactory: (configuration) => {
      latest = new RTCPeerConnection(continual ? withContinualGathering(configuration) : configuration);
      return latest as unknown as globalThis.RTCPeerConnection;
    },
    onError: input.onFailure,
    onScreenEnded: input.onScreenEnded,
    telemetry: input.telemetry,
    // The browser's network events never fire in React Native. Continual gathering moves most
    // calls to the new network itself, so a path change restarts ICE only if it did not.
    watchNetwork: continual ? gateNetworkRestarts(watchNetwork, () => latest) : watchNetwork,
  });
  return createSFUConnectionMediaClient(client);
}
/** The mute path needs `setLocalSourceIntent` and `closeForcedLocalPublication`: without them every mute takes the forced-close path and fails on the bundled transport. */
export function createSFUConnectionMediaClient(client: SFUClient): NativeMediaClient {
  return {
    prepareLocalPublicationTarget: client.prepareLocalPublicationTarget.bind(client),
    setLocalPublicationTarget: client.setLocalPublicationTarget.bind(client),
    cancelPreparedLocalPublicationTarget: client.cancelPreparedLocalPublicationTarget.bind(client),
    pauseLocalCapture: client.pauseLocalCapture.bind(client),
    setLocalSourceIntent: client.setLocalSourceIntent.bind(client),
    closeForcedLocalPublication: client.closeForcedLocalPublication.bind(client),
    observeLocalPublications: client.observeLocalPublications.bind(client),
    observeRemotePublications: client.observeRemotePublications.bind(client),
    start: client.start.bind(client),
    stop: client.stop.bind(client),
    restart: (input) => client.restart("provider" in input ? mediaBootstrap(input) : input),
    prepareLocalTrack: client.prepareLocalTrack.bind(client),
    clearPreparedLocalTrack: client.clearPreparedLocalTrack.bind(client),
    getSnapshot: client.getSnapshot.bind(client),
    subscribe: client.subscribe.bind(client),
  };
}
function createSyncClient(syncURL: string, input: SyncFactoryInput, lifecycle: ReturnType<typeof createReactNativeSyncLifecycle>, webSocket: ReturnType<typeof createReactNativeWebSocketFactory>, storage: ReactNativeAsyncStorage | undefined, dialTimeoutMs: number) {
  const subject = input.access.subject;
  const scope = `${subject.tenantId}:${subject.episodeId}:${subject.participantId}`;
  return createV1SyncClient({
    url: syncURL,
    token: input.token,
    mediaPlane: input.media,
    telemetry: input.telemetry,
    lifecycle,
    webSocket,
    dialTimeoutMs,
    entryConfirmation: true,
    observeAppState: observeNativeFocus,
    deviceKind: nativeDeviceKind(),
    ...(storage ? { pendingStore: new AsyncStorageV1PendingTargetStore({ scope, storage }) } : {}),
  });
}
function createChatFileTransport(apiBaseURL: string, input: ChatFileFactoryInput, fetch: typeof globalThis.fetch) {
  return createChalkChatFileHttpTransport({ baseUrl: apiBaseURL, token: input.token, fetch });
}
function createWhiteboardClient(apiBaseURL: string, url: string, input: WhiteboardFactoryInput, fetch: typeof globalThis.fetch, lifecycle: ReturnType<typeof createReactNativeSyncLifecycle>, webSocket: ReturnType<typeof createReactNativeWebSocketFactory>, dialTimeoutMs: number) {
  const files = createChalkWhiteboardV1FileDownloadTransport({
    baseUrl: apiBaseURL,
    token: input.token,
    fetch,
  });
  return createChalkWhiteboardV1Client({
    url,
    token: input.token,
    files,
    lifecycle,
    webSocket,
    dialTimeoutMs,
    onWatchdogReplacement: input.onWatchdogReplacement,
    onSummary: (summary) => {
      input.onSummary(summary);
    },
  });
}
/** Names the host app and versions on the Sync entry query, for Sync's socket evidence. Previous Sync ignores them. */
export function withClientBuild(value: string): string {
  const url = new URL(value);
  for (const [key, value] of clientBuild()) url.searchParams.set(key, value);
  return url.toString();
}
function whiteboardURL(syncURL: string): string {
  const url = new URL(syncURL);
  url.pathname = "/v1/whiteboard";
  url.search = "";
  url.hash = "";
  return url.toString();
}
