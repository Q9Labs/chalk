import {
  parseRecordingPresentationTimelineV1,
  type RecordingMediaSourceV1,
  type RecordingPresentationAssetV1,
  type RecordingPresentationEventV1,
  type RecordingPresentationParticipantV1,
  type RecordingPresentationReactionV1,
  type RecordingPresentationTimelineV1,
} from "@q9labsai/recording-presentation";
import { LAST_WHITEBOARD_REVISION } from "./whiteboard-state.js";

// A heavy Episode for the native compositor: three cameras, speaker changes,
// a screen share with a gap, a whiteboard lesson, reactions, a raised
// hand, chat, a camera turning off, and a late joiner. Dev and benchmark use only.

export const RECORDING_ID = "00000000-0000-4000-8000-000000000201";
export const EPISODE_ID = "00000000-0000-4000-8000-000000000202";
export const ORIGIN_AUTHORITY_ID = "00000000-0000-4000-8000-000000000204";
const SPACE_ID = "00000000-0000-4000-8000-000000000203";
/** `talks` is an FFmpeg expression of when each person is heard. Riley also says one second over Avery, which must not take the picture. */
export const PEOPLE = [
  { id: "00000000-0000-4000-8000-000000000211", name: "Avery Chen", hue: 0, talks: "between(mod(t,24),0,12)" },
  { id: "00000000-0000-4000-8000-000000000212", name: "Morgan Diaz", hue: 120, talks: "between(mod(t,24),13,18)" },
  { id: "00000000-0000-4000-8000-000000000213", name: "Riley Okafor", hue: 240, talks: "between(mod(t,24),19,24)+between(mod(t,24),6,7)" },
] as const;
const LATE_JOINER = { id: "00000000-0000-4000-8000-000000000214", name: "Jordan Park" };
const REACTIONS: readonly RecordingPresentationReactionV1["value"][] = ["👍", "🎉", "❤️", "😂", "😮"];

/** One after another they fill the most the picture holds, with a long message and other scripts. */
const MESSAGES = [
  { from: 0, text: "because the sun is closer in summer?" },
  { from: 2, text: "no, it is because the Earth is tilted! So in June the north leans towards the sun, and in December it leans away from it, which is why the days get shorter" },
  { from: 0, text: "شكرا، الآن فهمت الدرس" },
  { from: 1, text: "ठीक है, 你好, Привет 🎉" },
] as const;

type EventDraft = RecordingPresentationEventV1 extends infer Event ? (Event extends { readonly sequence: number } ? Omit<Event, "sequence"> : never) : never;

export interface FixtureShape {
  readonly durationMs: number;
  readonly width: number;
  readonly height: number;
}

export interface FixtureSources {
  readonly cameras: readonly RecordingMediaSourceV1[];
  readonly microphones: readonly RecordingMediaSourceV1[];
  readonly screen: RecordingMediaSourceV1;
  readonly screenStartMs: number;
  readonly screenEndMs: number;
  /** The state assets of whiteboard revisions 1 and 2. */
  readonly whiteboardAssetIds: readonly [string, string];
}

/** The point `fraction` of the way through the Episode. */
export function momentAt(durationMs: number, fraction: number): number {
  return Math.round(durationMs * fraction);
}

function participant(id: string, displayName: string, joinOrdinal: number, overrides: Partial<RecordingPresentationParticipantV1> = {}): RecordingPresentationParticipantV1 {
  return {
    id,
    displayName,
    joinOrdinal,
    joined: true,
    microphoneMuted: false,
    cameraEnabled: true,
    screenShareEnabled: false,
    speaking: false,
    activeSpeaker: false,
    handRaised: false,
    ...overrides,
  };
}

function reactionEvents(durationMs: number): EventDraft[] {
  const events: EventDraft[] = [];
  for (let atMs = 15_000, index = 0; atMs < durationMs; atMs += 30_000, index += 1) {
    const person = PEOPLE[index % PEOPLE.length]!;
    const reaction = { id: `reaction-${index}`, participantId: person.id, displayName: person.name, value: REACTIONS[index % REACTIONS.length]!, occurredAtMs: atMs, expiresAtMs: Math.min(durationMs, atMs + 4_000) };
    events.push({ atMs, kind: "reaction_added", reaction });
  }
  return events;
}

function chatEvents(durationMs: number): EventDraft[] {
  const events: EventDraft[] = [];
  for (let startMs = 20_000; startMs < durationMs - 10_000; startMs += 40_000) {
    for (const [index, { from, text }] of MESSAGES.entries()) {
      const { id, name } = PEOPLE[from];
      const atMs = startMs + index * 1_500;
      const sequence = events.length + 1;
      events.push({ atMs, kind: "chat_message_added", message: { id: `message-${sequence}`, sequence, participantId: id, displayName: name, text, createdAtMs: atMs, displayTime: "10:47", attachments: [] } });
    }
  }
  return events;
}

/** The screen share, both whiteboard revisions, the raised hand, the camera that turns off and the late joiner. */
function sceneEvents(durationMs: number, sources: FixtureSources): EventDraft[] {
  const at = (fraction: number): number => momentAt(durationMs, fraction);
  const { screen, screenStartMs, screenEndMs } = sources;
  const [revisionOne, revisionTwo] = sources.whiteboardAssetIds;
  const presenter = PEOPLE[1].id;
  return [
    { atMs: screenStartMs, kind: "participant_screen_share_changed", participantId: presenter, enabled: true },
    { atMs: screenStartMs, kind: "media_source_changed", source: { ...screen, visible: true } },
    { atMs: screenStartMs, kind: "shared_content_changed", sharedContent: { kind: "screen_share", participantId: presenter, sourceId: screen.sourceId } },
    { atMs: screenEndMs, kind: "shared_content_changed", sharedContent: { kind: "whiteboard", sceneId: "scene-1", revision: 1, stateAssetId: revisionOne } },
    { atMs: screenEndMs, kind: "participant_screen_share_changed", participantId: presenter, enabled: false },
    { atMs: screenEndMs, kind: "media_source_changed", source: { ...screen, visible: false } },
    { atMs: at(0.6), kind: "shared_content_changed", sharedContent: { kind: "whiteboard", sceneId: "scene-1", revision: 2, stateAssetId: revisionTwo } },
    ...Array.from({ length: LAST_WHITEBOARD_REVISION - 2 }, (_, index): EventDraft => ({ atMs: at(0.61 + index * 0.017), kind: "shared_content_changed", sharedContent: { kind: "whiteboard", sceneId: "scene-1", revision: 3 + index, stateAssetId: revisionTwo } })),
    { atMs: at(0.75), kind: "shared_content_changed", sharedContent: { kind: "none" } },
    { atMs: at(0.75), kind: "participant_camera_changed", participantId: PEOPLE[2].id, enabled: false },
    { atMs: at(0.75), kind: "media_source_changed", source: { ...sources.cameras[2]!, visible: false } },
    { atMs: at(0.7), kind: "participant_hand_raised_changed", participantId: presenter, raised: true },
    { atMs: at(0.85), kind: "participant_hand_raised_changed", participantId: presenter, raised: false },
    { atMs: at(0.8), kind: "participant_joined", participant: participant(LATE_JOINER.id, LATE_JOINER.name, 4, { cameraEnabled: false, microphoneMuted: true }) },
  ];
}

export function fixtureTimeline(shape: FixtureShape, sources: FixtureSources, assets: readonly RecordingPresentationAssetV1[]): RecordingPresentationTimelineV1 {
  const { durationMs } = shape;
  const chat = chatEvents(durationMs);
  const drafts = [...reactionEvents(durationMs), ...chat, ...sceneEvents(durationMs, sources)];
  const events = drafts.sort((left, right) => left.atMs - right.atMs).map((event, index) => ({ ...event, sequence: index + 1 }));
  return parseRecordingPresentationTimelineV1({
    schemaVersion: "recording_presentation.v1",
    recordingId: RECORDING_ID,
    episodeId: EPISODE_ID,
    clock: { origin: "capture_ready", timebase: "recording_relative_ms", captureEpoch: 1, originAuthorityId: ORIGIN_AUTHORITY_ID, durationMs },
    sourceCursors: { episodeControlStartRevision: 1, episodeControlEndRevision: 2, chatStartSequence: 0, chatEndSequence: chat.length, whiteboardStartRevision: 0, whiteboardEndRevision: LAST_WHITEBOARD_REVISION, capturePlanStartRevision: 1, capturePlanEndRevision: 2 },
    initial: {
      elapsedMs: 0,
      profile: {
        name: "recording-space",
        version: "recording-space.v1",
        viewport: { width: shape.width, height: shape.height, deviceScaleFactor: 1 },
        locale: "en",
        timeZone: "UTC",
        fontAssetIds: [],
        theme: { skin: "classic", colorScheme: "light", palette: "light", texture: "none", stageBackground: true, generatedAvatars: true },
      },
      space: { id: SPACE_ID, name: "Weekly design review" },
      view: { layout: "grid", sidebar: "chat" },
      participants: PEOPLE.map((person, index) => participant(person.id, person.name, index + 1, { handRaised: index === 2 })),
      media: [...sources.cameras, ...sources.microphones, { ...sources.screen, visible: false }],
      chat: { retainedFloorSequence: null, headSequence: 0, messages: [] },
      sharedContent: { kind: "none" },
      reactions: [],
    },
    events,
    assets,
  });
}
