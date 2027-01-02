import { whiteboardFileAvailability } from "../whiteboard/file-urls";
import { EpisodeStatusError, retryAfterMilliseconds } from "./episode-status";
import { SFUClient, createSFUHTTPTransport } from "../media";
import { createChalkChatFileHttpTransport } from "../chat-files";
import { browserDeviceKind, createBrowserWebSocketFactory, createV1SyncClient, defaultClock, directFirstSyncOptions } from "../sync";
import { createChalkWhiteboardV1Client, createChalkWhiteboardV1FileDownloadTransport } from "../whiteboard";
import { makeConnectionPlatformLayer, type ConnectionDependencies, type ConnectionMediaFactoryInput, type ConnectionMediaClient, type ConnectionSyncFactoryInput, type ConnectionWhiteboardFactoryInput } from "./dependencies";
import { createBrowserMediaDevices } from "./media-devices";
import { holdScreenAwake } from "./screen-wake-lock";
import { withRequestContext } from "../session";
import { mediaBootstrap } from "../access/media-bootstrap";
import type { SFUClientOptions } from "../media/types";
import type { SyncLifecycle, SyncWebSocketFactory } from "../sync/types";
import { directOrigin, type DirectPathMode } from "../direct-path";
import * as apiUrls from "../api-urls";
import { directSyncUrl, whiteboardUrl } from "../urls";
const apiFetch = withRequestContext();
export type ProductionMediaPlatform = Pick<SFUClientOptions, "peerConnectionFactory" | "onRemoteTrack" | "videoTilesHiddenByDefault">;
export type ProductionSyncPlatform = {
  readonly lifecycle?: SyncLifecycle;
  readonly webSocket?: SyncWebSocketFactory;
  readonly persistence?: "browser" | "memory";
};
export function createDefaultConnectionDependencies(options: {
  readonly apiBaseURL: string;
  readonly syncURL: string;
  readonly syncDirectURL?: string | null;
  readonly directPath?: DirectPathMode;
  readonly whiteboardURL?: string | null;
  readonly media?: ProductionMediaPlatform;
  readonly sync?: ProductionSyncPlatform;
}): ConnectionDependencies {
  return {
    clock: { ...defaultClock, monotonic: () => performance.now() },
    mediaDevices: createBrowserMediaDevices(),
    getEpisodeStatus: async (access, signal) => {
      const response = await apiFetch(apiUrls.episodeStatus(options.apiBaseURL, access.subject), {
        headers: { Authorization: `Bearer ${access.media.token}` },
        signal,
        cache: "no-store",
        credentials: "omit",
      });
      if (!response.ok) throw new EpisodeStatusError(response.status, retryAfterMilliseconds(response.headers.get("Retry-After"), Date.now()));
      const body: unknown = await response.json();
      if (typeof body === "object" && body !== null && "status" in body && (body.status === "active" || body.status === "ending" || body.status === "ended")) return body.status;
      throw new TypeError("Invalid Episode status");
    },
    getSeatLapsed: async (access, signal) => {
      // The telemetry credential outlives the media one, which has often expired by the time a frozen page returns.
      const response = await apiFetch(apiUrls.episodeStatus(options.apiBaseURL, access.subject), {
        headers: { Authorization: `Bearer ${access.telemetry?.token ?? access.media.token}` },
        signal,
        cache: "no-store",
        credentials: "omit",
      });
      if (!response.ok) return false;
      const body: unknown = await response.json();
      return typeof body === "object" && body !== null && "status" in body && body.status === "active" && "seat_lapsed" in body && body.seat_lapsed === true;
    },
    cancelPendingAdmission: async (access, signal) => {
      const response = await apiFetch(apiUrls.cancelJoin(options.apiBaseURL, access.subject), {
        method: "POST",
        headers: { Authorization: `Bearer ${access.media.token}` },
        signal,
      });
      if (!response.ok) throw new Error(`Admission cancellation failed with HTTP ${response.status}`);
      const body: unknown = await response.json();
      return typeof body === "object" && body !== null && "cancelled" in body && body.cancelled === true;
    },
    createMediaClient: (input) => createMediaClient(options.apiBaseURL, options.directPath ?? "auto", input, options.media),
    createSyncClient: (input) => createSyncClient(options.syncURL, options.syncDirectURL, options.directPath ?? "auto", input, options.sync),
    createChatFileTransport: (input) => createChalkChatFileHttpTransport({ baseUrl: options.apiBaseURL, token: input.token }),
    createWhiteboardClient: options.whiteboardURL === null ? undefined : (input) => createWhiteboardClient(options.apiBaseURL, options.whiteboardURL ?? whiteboardUrl(options.syncURL), input),
    subscribeForeground: subscribeBrowserForeground,
    holdScreenAwake: () => holdScreenAwake(),
    createId: () => {
      const random = globalThis.crypto;
      if (!random?.randomUUID) throw new TypeError("A secure browser identifier source is required");
      return random.randomUUID();
    },
  };
}
/** Production foreign-adapter Layer. Tests replace it with makeFakeConnectionPlatformLayer. */
export const makeProductionConnectionPlatformLayer = (options: { readonly apiBaseURL: string; readonly syncURL: string; readonly whiteboardURL?: string | null }) => makeConnectionPlatformLayer(createDefaultConnectionDependencies(options));
function subscribeBrowserForeground(listener: () => void): () => void {
  const documentTarget = globalThis.document;
  const windowTarget = globalThis.window;
  if (!documentTarget || !windowTarget) return () => undefined;
  const onVisibility = () => {
    if (documentTarget.visibilityState === "visible") listener();
  };
  documentTarget.addEventListener("visibilitychange", onVisibility);
  windowTarget.addEventListener("pageshow", listener);
  return () => {
    documentTarget.removeEventListener("visibilitychange", onVisibility);
    windowTarget.removeEventListener("pageshow", listener);
  };
}
function createMediaClient(apiBaseURL: string, directPath: DirectPathMode, input: ConnectionMediaFactoryInput, mediaPlatform?: ProductionMediaPlatform): ConnectionMediaClient {
  const { subject } = input.access;
  const replaceMediaConnection = input.replaceMediaConnection;
  const bootstrap = mediaBootstrap(input.access.media);
  const client = new SFUClient({
    bootstrap,
    participantId: subject.participantId,
    replaceMediaConnection: replaceMediaConnection ? async (observedConnectionId) => mediaBootstrap(await replaceMediaConnection(observedConnectionId)) : undefined,
    transport: createSFUHTTPTransport({
      apiBaseURL,
      credential: input.credential,
      ...(input.refreshCredential ? { refreshCredential: input.refreshCredential } : {}),
      onDiagnostic: input.onTransportDiagnostic,
      traceparent: input.traceparent,
      tenantId: subject.tenantId,
      spaceId: subject.spaceId,
      episodeId: subject.episodeId,
      participantId: subject.participantId,
      // The grant decides, so an older API without the capability keeps the per-operation routes.
      // The grant advertises the direct door; the Tunnel (apiBaseURL) stays the fallback, and `off` keeps every call on it.
      ...(directPath === "auto" && bootstrap.capabilities?.directSignalingUrl ? { directBaseURL: bootstrap.capabilities.directSignalingUrl } : {}),
      ...(input.onTransportPath ? { onPath: input.onTransportPath } : {}),
    }),
    onError: input.onFailure,
    // A pending local offer is a bug signal, not a failure. Log it so the next rig run names the call that started it.
    onDiagnostic: (event) => console.warn("chalk.media.local_offer_pending", event),
    onReceiveHealth: input.onTransportDiagnostic,
    telemetry: input.telemetry,
    onScreenEnded: input.onScreenEnded,
    ...mediaPlatform,
  });
  return bindConnectionMediaClient(client, (input) => client.restart("provider" in input ? mediaBootstrap(input) : input));
}
type BoundMediaClient = Pick<
  ConnectionMediaClient,
  | "setLocalPublicationTarget"
  | "pauseLocalCapture"
  | "setLocalSourceIntent"
  | "closeForcedLocalPublication"
  | "observeLocalPublications"
  | "observeRemotePublications"
  | "observeAudioElement"
  | "remotePublicationsChanged"
  | "remoteParticipantsChanged"
  | "remoteMediaAllowedChanged"
  | "remotePublicationResumed"
  | "localPublicationWithdrawn"
  | "start"
  | "stop"
  | "prepareLocalTrack"
  | "clearPreparedLocalTrack"
  | "getSnapshot"
  | "subscribe"
> & {
  readonly prepareLocalPublicationTarget: NonNullable<ConnectionMediaClient["prepareLocalPublicationTarget"]>;
  readonly cancelPreparedLocalPublicationTarget: NonNullable<ConnectionMediaClient["cancelPreparedLocalPublicationTarget"]>;
};
export function bindConnectionMediaClient(client: BoundMediaClient, restart: ConnectionMediaClient["restart"]): ConnectionMediaClient {
  return {
    prepareLocalPublicationTarget: client.prepareLocalPublicationTarget.bind(client),
    cancelPreparedLocalPublicationTarget: client.cancelPreparedLocalPublicationTarget.bind(client),
    setLocalPublicationTarget: client.setLocalPublicationTarget.bind(client),
    ...(client.pauseLocalCapture ? { pauseLocalCapture: client.pauseLocalCapture.bind(client) } : {}),
    ...(client.setLocalSourceIntent ? { setLocalSourceIntent: client.setLocalSourceIntent.bind(client) } : {}),
    ...(client.closeForcedLocalPublication ? { closeForcedLocalPublication: client.closeForcedLocalPublication.bind(client) } : {}),
    observeLocalPublications: client.observeLocalPublications.bind(client),
    observeRemotePublications: client.observeRemotePublications.bind(client),
    ...(client.observeAudioElement ? { observeAudioElement: client.observeAudioElement.bind(client) } : {}),
    ...(client.remoteParticipantsChanged ? { remoteParticipantsChanged: client.remoteParticipantsChanged.bind(client) } : {}),
    ...(client.remoteMediaAllowedChanged ? { remoteMediaAllowedChanged: client.remoteMediaAllowedChanged.bind(client) } : {}),
    ...(client.remotePublicationsChanged ? { remotePublicationsChanged: client.remotePublicationsChanged.bind(client) } : {}),
    ...(client.remotePublicationResumed ? { remotePublicationResumed: client.remotePublicationResumed.bind(client) } : {}),
    ...(client.localPublicationWithdrawn ? { localPublicationWithdrawn: client.localPublicationWithdrawn.bind(client) } : {}),
    start: client.start.bind(client),
    stop: client.stop.bind(client),
    restart,
    prepareLocalTrack: client.prepareLocalTrack.bind(client),
    clearPreparedLocalTrack: client.clearPreparedLocalTrack.bind(client),
    getSnapshot: client.getSnapshot.bind(client),
    subscribe: client.subscribe.bind(client),
  };
}
function createSyncClient(syncURL: string, syncDirectURL: string | null | undefined, directPath: DirectPathMode, input: ConnectionSyncFactoryInput, syncPlatform?: ProductionSyncPlatform) {
  // A configured direct Sync URL wins, because the lobby warm socket was opened for it; otherwise the grant's door serves Sync too.
  const advertised = directOrigin(mediaBootstrap(input.access.media).capabilities?.directSignalingUrl);
  const directURL = directPath === "off" ? null : syncDirectURL || (advertised ? directSyncUrl(advertised) : null);
  if (!directURL) input.onTransportPath?.({ plane: "sync", path: "tunnel", fellBack: false });
  const platform = syncPlatformOptions(syncPlatform, input.access.subject);
  return createV1SyncClient({
    url: syncURL,
    onDiagnostic: input.onTransportDiagnostic,
    traceparent: input.traceparent,
    telemetry: input.telemetry,
    token: input.token,
    mediaPlane: input.media,
    collaboration: { name: "collaboration_v2", chatCursor: { afterSequence: null, retainedFloorSequence: null } },
    entryConfirmation: true,
    deviceKind: browserDeviceKind(),
    ...platform,
    ...directFirstSyncOptions(directURL, platform.webSocket, input.onTransportPath),
  });
}
function syncPlatformOptions(platform: ProductionSyncPlatform | undefined, subject: ConnectionSyncFactoryInput["access"]["subject"]) {
  return {
    webSocket: platform?.webSocket ?? createBrowserWebSocketFactory(),
    ...(platform?.lifecycle ? { lifecycle: platform.lifecycle } : {}),
    ...(platform?.persistence === "memory" ? {} : { persistenceScope: `${subject.tenantId}:${subject.episodeId}:${subject.participantId}` }),
  };
}
function createWhiteboardClient(apiBaseURL: string, url: string, input: ConnectionWhiteboardFactoryInput) {
  const files = createChalkWhiteboardV1FileDownloadTransport({
    baseUrl: apiBaseURL,
    token: input.token,
  });
  let uploadsEnabled = false;
  const board = createChalkWhiteboardV1Client({
    url,
    token: input.token,
    files: {
      getDownloadUrl: files.getDownloadUrl,
      get uploadFile() {
        return uploadsEnabled ? files.uploadFile : undefined;
      },
    },
    onWatchdogReplacement: input.onWatchdogReplacement,
    onSummary: input.onSummary,
  });
  void whiteboardUploadsEnabled(apiBaseURL).then((enabled) => {
    uploadsEnabled = enabled;
    input.onFilesChanged?.();
  });
  return board;
}

async function whiteboardUploadsEnabled(apiBaseURL: string): Promise<boolean> {
  try {
    const response = await fetch(whiteboardFileAvailability(apiBaseURL), {
      cache: "no-store",
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) return false;
    const value: unknown = await response.json();
    return typeof value === "object" && value !== null && "available" in value && value.available === true;
  } catch {
    // An older API or a failed capability check leaves downloads available.
    return false;
  }
}
