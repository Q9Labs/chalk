import type { CallStatsSample, Capability, ChalkWhiteboardV1Element, ChalkWhiteboardV1Event, ChalkWhiteboardV1Transport, ChatMessage, ClientEventHandler, ClientEventMap, ClientEventName, LinkQuality, Participant, ParticipantDeviceKind, RemoteMedia, SpaceSnapshot } from "@q9labsai/chalk-client";
import { createPreviewClient, createSnapshot } from "@q9labsai/chalk-react/preview";
import { boardActivity, planScene, smallScene } from "./board-scene";
import { cameraTrack, screenTrack } from "./media";

export type Person = {
  readonly id: string;
  readonly name: string;
  readonly camera?: boolean;
  readonly microphone?: boolean;
  readonly speaking?: boolean;
  readonly handRaised?: boolean;
  readonly sharing?: boolean;
  /** Marks this roster entry as an agent participant. */
  readonly agent?: boolean;
  /** Plain-text participant detail shown in the people panel. */
  readonly description?: string;
  /** Holds the host capabilities, so the roster marks the person as a host. */
  readonly host?: boolean;
  /** How this guest's own link reads to everyone else. */
  readonly quality?: "good" | "weak" | "poor";
  /** This guest dropped out of the call and is trying to come back. */
  readonly reconnecting?: boolean;
  /** The device this person declared, shown as a tile badge and in the People panel. */
  readonly device?: ParticipantDeviceKind;
};

const BACKGROUNDS = ["#4d5d73", "#5c6650", "#6b5b4f", "#64576b", "#49645d", "#665d42", "#315f72", "#6d5158"];

const SELF_ID = "you";
export const SELF_NAME = "Alex";
export const SPACE_NAME = "Q9 team";

export const PEOPLE: readonly Person[] = [
  { id: "nora", name: "Nora Patel" },
  { id: "akash", name: "Akash Rao" },
  { id: "sofia", name: "Sofia Lind" },
  { id: "malik", name: "Malik Haddad" },
  { id: "priya", name: "Priya Shah" },
  { id: "eli", name: "Eli Cohen" },
  { id: "june", name: "June Park" },
  { id: "tomas", name: "Tomás Ruiz" },
  { id: "lena", name: "Lena Vogel" },
  { id: "kenji", name: "Kenji Mori" },
  { id: "amara", name: "Amara Okafor" },
  { id: "omar", name: "Omar Siddiqui" },
];

const GUEST: readonly Capability[] = ["publishAudio", "publishVideo", "publishScreen", "subscribe", "raiseHand", "renameSelf", "sendChat", "sendReaction", "drawWhiteboard", "manageWhiteboard"];
export const HOST: readonly Capability[] = [...GUEST, "manageAdmission", "assignRoles", "muteOthers", "stopVideoOthers", "stopScreenOthers", "requestMediaOthers", "removeParticipant", "manageRecording", "endEpisode"];

export type LiveOptions = {
  readonly self?: Omit<Person, "id" | "name">;
  readonly others?: readonly Person[];
  readonly capabilities?: readonly Capability[];
  readonly status?: SpaceSnapshot["connection"]["status"];
  readonly board?: boolean;
  /** Who leads the board; a viewer follows them until they pick someone else. */
  readonly presenter?: string;
  readonly recording?: boolean;
  readonly chat?: readonly ChatMessage[];
  /** How many people are waiting to be let in; `true` is one. */
  readonly admission?: boolean | number;
  readonly lastError?: SpaceSnapshot["connection"]["lastError"];
  readonly offlinePending?: boolean;
  readonly mediaRequest?: boolean;
  readonly reactions?: boolean;
  /** A minute of call-stats windows for the call menu charts. */
  readonly network?: "steady" | "unstable";
  /** The tier the call menu and the header chip show for your own link. */
  readonly link?: LinkQuality;
};

const STEADY_RTT = [44, 43, 52, 47, 42, 41];
const STEADY_LOSS = [0, 0.4, 1.2, 0.3, 0, 0.1];
const UNSTABLE_RTT = [58, 120, 340, 410, 380, 350];
const UNSTABLE_LOSS = [0.5, 2, 6, 9, 8, 8];

/** Six 10-second windows, the history the call menu charts. */
function networkSamples(kind: "steady" | "unstable"): readonly CallStatsSample[] {
  const rtt = kind === "steady" ? STEADY_RTT : UNSTABLE_RTT;
  const loss = kind === "steady" ? STEADY_LOSS : UNSTABLE_LOSS;
  return rtt.map((rtt_ms, index) => ({
    window_ms: 10_000,
    connection_type: "udp" as const,
    rtt_ms,
    recv_loss_pct: loss[index],
    send_loss_pct: 0,
    send_bitrate_kbps: 1200 + (index % 3) * 40,
    recv_bitrate_kbps: 3400 - (index === 2 ? 700 : 0) + (index % 2) * 60,
  }));
}

const startedAt = new Date(Date.now() - (25 * 60 + 9) * 1000).toISOString();

function remoteMedia(others: readonly Person[]): RemoteMedia[] {
  return others.flatMap((person, index) => [
    ...(person.camera === false ? [] : [{ participantId: person.id, source: "camera" as const, publicationId: `${person.id}-camera`, track: cameraTrack(person.name, BACKGROUNDS[index % BACKGROUNDS.length]!) }]),
    ...(person.sharing ? [{ participantId: person.id, source: "screen" as const, publicationId: `${person.id}-screen`, track: screenTrack() }] : []),
  ]);
}

function admissionQueue(admission: LiveOptions["admission"], now: number) {
  return ["Rania Aziz", "Omar Haddad", "Lena Fischer"]
    .slice(0, admission === true ? 1 : admission || 0)
    .map((displayName, index) => ({ requestId: `req-${index + 1}`, participantId: `guest-${index + 1}`, displayName, initialRole: "guest" as const, eligibleRoles: ["guest" as const], expiresAt: new Date(now + 60_000).toISOString() }));
}

function pendingOffline(now: number) {
  return {
    pending: [
      { id: "o1", kind: "chat_message" as const, text: "Can everyone see my screen?", queuedAt: now - 12_000 },
      { id: "o2", kind: "hand_raise" as const, text: null, queuedAt: now - 9_000 },
    ],
    decisionNeeded: true,
    policy: "ask" as const,
  };
}

function whiteboardState(board: boolean, presenter: string | null, capabilities: readonly Capability[]): SpaceSnapshot["whiteboard"] {
  return {
    open: board,
    engine: { status: board ? "ready" : "unsubscribed", sceneId: board ? "scene-1" : null, revision: board ? "1" : null, presenting: board, presenterId: presenter, error: null },
    access: { canDraw: capabilities.includes("drawWhiteboard"), policy: "everyone", permissions: [] },
  };
}

type SelfMedia = { camera?: boolean; microphone?: boolean; sharing?: boolean };

function liveMedia(base: SpaceSnapshot["media"], options: LiveOptions, self: SelfMedia, now: number): SpaceSnapshot["media"] {
  return {
    ...base,
    local: {
      microphone: { source: "microphone", state: self.microphone ? "enabled" : "disabled", track: null },
      camera: { source: "camera", state: self.camera ? "enabled" : "disabled", track: self.camera ? cameraTrack(SELF_NAME, "#5d6b78") : null },
      screen: { source: "screen", state: self.sharing ? "enabled" : "disabled", track: self.sharing ? screenTrack() : null },
    },
    remote: remoteMedia(options.others ?? []),
    ...(options.network ? { callStats: networkSamples(options.network) } : {}),
    ...(options.link ? { link: options.link } : {}),
    incomingRequests: options.mediaRequest ? [{ requestId: "media-1", kind: "unmute", actorParticipantId: "nora", actorDisplayName: "Nora Patel", expiresAt: new Date(now + 60_000).toISOString() }] : [],
  };
}

export function liveSnapshot(options: LiveOptions = {}): SpaceSnapshot {
  const capabilities = options.capabilities ?? GUEST;
  const base = createSnapshot(capabilities);
  const self = { camera: true, microphone: true, ...options.self };
  const others = options.others ?? [];
  const now = Date.now();
  const roster: Participant[] = [participant({ id: SELF_ID, name: SELF_NAME, ...self }, capabilities), ...others.map((person) => participant(person, person.host ? HOST : GUEST))];
  return {
    ...base,
    connection: { status: options.status ?? "live", episode: { id: "ep_01JC9Q9TEAM", startedAt, deadline: null }, lastError: options.lastError ?? null, episodeEnded: false, removedByHost: false, timedOut: false },
    self: { ...base.self, participantId: SELF_ID, displayName: SELF_NAME, role: capabilities === HOST ? "host" : "guest", handRaised: self.handRaised ?? false },
    participants: {
      roster,
      admissionQueue: admissionQueue(options.admission, now),
      admissionPolicy: options.admission ? "knock" : "open",
    },
    media: liveMedia(base.media, options, self, now),
    chat: options.chat ? { ...base.chat, status: "ready", messages: options.chat } : { ...base.chat, status: "ready" },
    reactions: options.reactions ? { active: [{ eventId: "r1", participantId: "nora", displayName: "Nora Patel", reaction: "🎉", occurredAt: new Date(now).toISOString(), expiresAt: new Date(now + 60_000).toISOString() }] } : base.reactions,
    recording: { current: options.recording ? { recordingId: "rec-1", status: "recording", failureCode: null } : null },
    offline: options.offlinePending ? pendingOffline(now) : base.offline,
    whiteboard: whiteboardState(Boolean(options.board), options.presenter ?? null, capabilities),
  };
}

function participant(person: Person, capabilities: readonly Capability[]): Participant {
  return {
    participantId: person.id,
    displayName: person.name,
    role: "guest",
    ...(person.agent ? { identityKind: "agent" as const } : {}),
    ...(person.description === undefined ? {} : { description: person.description }),
    eligibleRoles: ["guest", "host"],
    capabilities,
    ...(person.device ? { identityId: `identity-${person.id}`, deviceKind: person.device } : {}),
    handRaised: person.handRaised ?? false,
    media: { microphone: person.microphone === false ? "inactive" : "active", camera: person.camera === false ? "inactive" : "active", screenShare: person.sharing ? "active" : "inactive" },
    presence: { state: person.reconnecting ? "disconnected" : "connected", speaking: person.speaking ?? false, activeSpeaker: person.speaking ?? false, ...(person.quality ? { connectionQuality: person.quality } : {}) },
  };
}

export function chatMessages(): ChatMessage[] {
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
  return [
    { messageId: "m1", clientMessageId: "c1", sequence: "1", participantId: "nora", displayName: "Nora Patel", text: "Morning! I put the plan in the board.", createdAt: at(6), attachments: [] },
    { messageId: "m2", clientMessageId: "c2", sequence: "2", participantId: SELF_ID, displayName: SELF_NAME, text: "hello brothers", createdAt: at(4), attachments: [] },
    {
      messageId: "m3",
      clientMessageId: "c3",
      sequence: "3",
      participantId: "akash",
      displayName: "Akash Rao",
      text: "Here is the logo lockup we talked about.",
      createdAt: at(2),
      attachments: [{ attachmentId: "a1", fileName: "q9labs-logo-lockup-white-on-black.jpg", mimeType: "image/jpeg", byteLength: 482_113 }],
    },
  ];
}

export type CallStateClient = ReturnType<typeof createCallStateClient>;

/** The preview client plus the two seams Chalk needs from a live client: lifecycle events and a whiteboard transport. */
/** What the fixture board holds: the plan scene or one small word, the people who move their pointers over it, and a relay channel to other tabs. */
export type BoardFixture = { readonly scene?: boolean | "small"; readonly people?: readonly Person[]; readonly relay?: string; readonly pointers?: "roaming" | "edges" };

/** `?limit=<seconds>` puts any call fixture that many seconds from its time limit, to check the time-limit bar beside that state. */
export function galleryLimit(): number | null {
  const value = Number(new URLSearchParams(globalThis.location?.search ?? "").get("limit"));
  return Number.isFinite(value) && value > 0 ? value : null;
}

function withGalleryLimit(snapshot: SpaceSnapshot): SpaceSnapshot {
  const seconds = galleryLimit();
  if (seconds === null) return snapshot;
  const episode = snapshot.connection.episode ?? { id: "gallery-limit", startedAt: new Date(Date.now() - 3_000_000).toISOString() };
  return { ...snapshot, connection: { ...snapshot.connection, episode: { ...episode, deadline: new Date(Date.now() + seconds * 1000).toISOString() } } };
}

export function createCallStateClient(snapshot: SpaceSnapshot, board: BoardFixture = {}) {
  const client = createPreviewClient(withGalleryLimit(snapshot));
  const handlers = new Map<ClientEventName, Set<(event: never) => void>>();
  const on = <TEvent extends ClientEventName>(event: TEvent, handler: ClientEventHandler<TEvent>) => {
    const set = handlers.get(event) ?? new Set();
    set.add(handler as (event: never) => void);
    handlers.set(event, set);
    return () => void set.delete(handler as (event: never) => void);
  };
  const emit = <TEvent extends ClientEventName>(event: TEvent, payload: ClientEventMap[TEvent]) => {
    for (const handler of handlers.get(event) ?? []) (handler as (event: ClientEventMap[TEvent]) => void)(payload);
  };
  const transport = boardTransport(
    board,
    (presenting) => client.updateSnapshot((current) => ({ ...current, whiteboard: { ...current.whiteboard, open: presenting, engine: { ...current.whiteboard.engine, status: "ready", sceneId: "scene-1", revision: "1", presenting } } })),
    (access) => client.updateSnapshot((current) => ({ ...current, whiteboard: { ...current.whiteboard, access: access(current.whiteboard.access) } })),
  );
  // The live client goes from leaving to left once the connection closes; the preview client stops at leaving.
  const previewLeave = client.leave.bind(client);
  const leave = async () => {
    await previewLeave();
    client.updateSnapshot((current) => ({ ...current, connection: { ...current.connection, status: "left" } }));
  };
  return Object.assign(client, { on, emit, leave, whiteboard: { transport: () => transport } });
}

type WhiteboardAccess = SpaceSnapshot["whiteboard"]["access"];

function boardTransport(board: BoardFixture, present: (presenting: boolean) => void, access: (change: (current: WhiteboardAccess) => WhiteboardAccess) => void): ChalkWhiteboardV1Transport {
  const listeners = new Set<(event: ChalkWhiteboardV1Event) => void>();
  let revision = 1;
  let stopActivity: (() => void) | undefined;
  const snapshot = (): ChalkWhiteboardV1Event => ({ type: "snapshot", sceneId: "scene-1", revision: String(revision), elements: board.scene === "small" ? smallScene() : board.scene ? planScene() : [] });
  const commit = () => ({ operationId: `op-${++revision}`, sceneId: "scene-1", revision: String(revision) });
  // Like Sync, a relay sends each accepted update to the other tabs on the same board, not back to its writer.
  const relay = board.relay ? new BroadcastChannel(board.relay) : undefined;
  if (relay)
    relay.onmessage = (event: MessageEvent<readonly ChalkWhiteboardV1Element[]>) => {
      const update: ChalkWhiteboardV1Event = { type: "update", sceneId: "scene-1", revision: String(++revision), elements: event.data };
      listeners.forEach((listener) => listener(update));
    };
  return {
    startSceneSubscription: () => Promise.resolve(),
    stopSceneSubscription: () => undefined,
    subscribe: (listener) => {
      listeners.add(listener);
      queueMicrotask(() => listener(snapshot()));
      if (board.people?.length && !stopActivity) stopActivity = boardActivity(board.people, (event) => listeners.forEach((each) => each(event)), board.pointers);
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        stopActivity?.();
        stopActivity = undefined;
      };
    },
    submitUpdate: async (input) => {
      relay?.postMessage(input.elements);
      return commit();
    },
    sendCursor: () => undefined,
    sendView: () => true,
    requestSnapshot: async () => {
      for (const listener of listeners) listener(snapshot());
    },
    clear: async () => commit(),
    // Like Sync, a host's choice for one person replaces the earlier one.
    setDrawPermission: async (participantId, canDraw) => access((current) => ({ ...current, permissions: [...current.permissions.filter((permission) => permission.participantId !== participantId), { participantId, canDraw }] })),
    setDrawPolicy: async (policy) => access((current) => ({ ...current, policy })),
    setPresentation: async (presenting) => present(presenting),
    files: {
      getDownloadUrl: async () => ({ downloadUrl: "about:blank", expiresAt: new Date(Date.now() + 60_000).toISOString() }),
    },
  };
}
