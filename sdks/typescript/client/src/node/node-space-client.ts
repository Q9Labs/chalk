import * as apiUrls from "../api-urls";
import type { ConnectionDependencies } from "../connection/dependencies";
import { streamFromTracks } from "../connection/media-devices";
import { ConnectionError } from "../connection/types";
import type { SpaceClientPlatform } from "../space-client/core";
import { createSpaceClientForPlatform } from "../space-client/space-client";
import type { OfflineActionsStorage } from "../space-client/offline-actions-storage";
import type { SpaceClient, SpaceClientOptions } from "../space-client/types";
import { defaultClock } from "../sync/direct-first";
import { createBrowserWebSocketFactory } from "../sync/browser";
import type { SyncLifecycle } from "../sync/types";
import { postTelemetry } from "../telemetry/send";
import { TelemetryOutbox } from "../telemetry/outbox";
import type { TelemetryPlatform } from "../telemetry/types";
import { DEFAULT_API_BASE_URL, normalizeBaseUrl } from "../urls";

export type NodeSpaceClient = {
  readonly client: SpaceClient;
  readonly microphone: NodeAudioSource;
};

export type NodePlatform = {
  readonly webrtc: NodeWebRTC;
  readonly apiBaseUrl?: string;
  readonly syncUrl?: string;
  readonly onRemoteTrack?: (track: NodeRemoteTrack) => void;
  readonly onConnectionDiagnostic?: SpaceClientPlatform["onConnectionDiagnostic"];
};

export type NodeRemoteTrack = {
  readonly participantId: string;
  readonly publicationId: string;
  readonly source: "microphone" | "camera" | "screen" | "screen_audio";
  readonly track: MediaStreamTrack;
};

export interface NodeWebRTC {
  createPeerConnection(configuration: RTCConfiguration): RTCPeerConnection;
  readonly supportsCandidatePool: boolean;
  createAudioSource(): NodeAudioSource;
  createAudioSink(track: MediaStreamTrack): NodeAudioSink;
}

export interface NodeAudioSource {
  /** A new track on this source for each capture, so muting can end a track the way a browser ends a capture. */
  createTrack(): MediaStreamTrack;
  write(frame: PcmFrame): void;
  close(): void;
}

export interface NodeAudioSink {
  onFrame(listener: (frame: PcmFrame) => void): () => void;
  close(): void;
}

export type PcmFrame = {
  readonly samples: Int16Array;
  readonly sampleRate: number;
  readonly channels: 1;
  readonly timestampMs: number;
};

export type NodeSpaceClientComposition = {
  readonly options: SpaceClientOptions;
  readonly platform: SpaceClientPlatform;
  readonly microphone: NodeAudioSource;
};

/** Creates a SpaceClient whose capture, Sync lifecycle, media plane and storage do not depend on a browser. */
export function createNodeSpaceClient(options: SpaceClientOptions, platform: NodePlatform): NodeSpaceClient {
  const composition = nodeSpaceClientComposition(options, platform);
  const client = createSpaceClientForPlatform(composition.options, composition.platform);
  return { client: closeSourceWithClient(client, composition.microphone), microphone: composition.microphone };
}

/** The composition, separate so tests can replace only real network boundaries while running the same browser-free platform pieces. */
export function nodeSpaceClientComposition(options: SpaceClientOptions, platform: NodePlatform): NodeSpaceClientComposition {
  const microphone = platform.webrtc.createAudioSource();
  const apiBaseUrl = normalizeBaseUrl(platform.apiBaseUrl ?? options.baseUrl ?? DEFAULT_API_BASE_URL);
  const lifecycle = alwaysActiveLifecycle();
  const dependencies: Partial<ConnectionDependencies> = {
    telemetry: new TelemetryOutbox({ platform: createNodeTelemetryPlatform(), endpoint: (tenantId) => apiUrls.telemetry(apiBaseUrl, tenantId), build: { platform: "node" } }),
    clock: { ...defaultClock, monotonic: () => performance.now() },
    mediaDevices: {
      getUserMedia: async (constraints) => {
        if (constraints.video) throw unsupportedNodeCapture("Node camera capture is not available in this release");
        return streamFromTracks(constraints.audio ? [microphone.createTrack()] : []);
      },
      getDisplayMedia: async () => {
        throw unsupportedNodeCapture("Node screen capture is not available in this release");
      },
      enumerateDevices: async () => [],
      releaseTrack: (track) => track.stop(),
    },
    subscribeForeground: () => () => undefined,
    createId: () => crypto.randomUUID(),
  };
  return {
    options: { ...options, offlineActionsStorage: memoryOfflineActionsStorage() },
    platform: {
      apiBaseUrl: platform.apiBaseUrl,
      syncUrl: platform.syncUrl,
      whiteboardUrl: null,
      initialCameraEnabled: false,
      onConnectionDiagnostic: platform.onConnectionDiagnostic,
      media: {
        peerConnectionFactory: (configuration) => platform.webrtc.createPeerConnection(nodePeerConfiguration(configuration, platform.webrtc.supportsCandidatePool)),
        onRemoteTrack: platform.onRemoteTrack,
        videoTilesHiddenByDefault: true,
      },
      sync: {
        lifecycle,
        webSocket: createBrowserWebSocketFactory(),
        persistence: "memory",
      },
      dependencies,
    },
    microphone,
  };
}

function nodePeerConfiguration(configuration: RTCConfiguration, supportsCandidatePool: boolean): RTCConfiguration {
  if (supportsCandidatePool) return configuration;
  const { iceCandidatePoolSize: _omitted, ...rest } = configuration;
  return rest;
}

function alwaysActiveLifecycle(): SyncLifecycle {
  return {
    subscribe(listener) {
      listener("active");
      listener("online");
      return () => undefined;
    },
  };
}

function unsupportedNodeCapture(message: string): ConnectionError {
  return new ConnectionError({ code: "unsupported_environment", action: null, recoverable: false, message });
}

function memoryOfflineActionsStorage(): OfflineActionsStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
  };
}

function createNodeTelemetryPlatform(): TelemetryPlatform {
  return {
    now: () => performance.now(),
    wall: () => Date.now(),
    uuid: () => crypto.randomUUID(),
    online: () => true,
    hidden: () => false,
    subscribe: () => () => undefined,
    send: (request) => postTelemetry(globalThis.fetch, request),
  };
}

function closeSourceWithClient(client: SpaceClient, microphone: NodeAudioSource): SpaceClient {
  const closeClient = client.close.bind(client);
  const disposeClient = client.dispose.bind(client);
  let closed = false;
  const closeMicrophone = () => {
    if (closed) return;
    closed = true;
    microphone.close();
  };
  return Object.assign(client, {
    close: async () => {
      try {
        await closeClient();
      } finally {
        closeMicrophone();
      }
    },
    dispose: () => {
      disposeClient();
      closeMicrophone();
    },
  });
}
