// fallow-ignore-file complexity -- scene composition maps each presentation rule to one tile or span; the branches are the rules, and the scene and stage-geometry tests cover each one.
import { createRecordingPresentationCursor, type RecordingPresentationParticipantV1, type RecordingPresentationSnapshotV1, type RecordingPresentationTimelineV1 } from "@q9labsai/recording-presentation";
import type { DecodedMediaIndexV1, DecodedVisualSourceV1 } from "../decoded-media.js";
import type { AnnotationOverlay } from "./annotation-timeline.js";
import { recordingLayout, type Rect } from "./layout.js";
import type { Speech } from "./speech.js";

export type { Rect } from "./layout.js";

export interface SceneParticipant {
  readonly id: string;
  readonly displayName: string;
  readonly handRaised: boolean;
  readonly speaking: boolean;
  readonly avatarAssetId?: string;
}

export type VideoFit = "cover" | "contain";

export interface SceneVideo {
  readonly sourceId: string;
  readonly fit: VideoFit;
}

export type SceneTile =
  | { readonly kind: "participant"; readonly rect: Rect; readonly participant: SceneParticipant; readonly prominent: boolean; readonly video?: SceneVideo }
  | { readonly kind: "screen_share"; readonly rect: Rect; readonly participant: SceneParticipant; readonly video?: SceneVideo; readonly annotation?: AnnotationOverlay }
  | { readonly kind: "whiteboard"; readonly rect: Rect; readonly stateAssetId: string; readonly revision: number }
  | { readonly kind: "more"; readonly rect: Rect; readonly count: number };

export interface SceneReaction {
  readonly value: string;
  readonly displayName: string;
}

export interface SceneFace {
  readonly rect: Rect;
  readonly participant: SceneParticipant;
  readonly video?: SceneVideo;
}

/** The class's name on its own: the opening, and any stretch with nobody in the room. */
export interface SceneTitle {
  readonly name: string;
  readonly detail?: string;
  readonly logoAssetId?: string;
  readonly faces: readonly SceneFace[];
}

/** Everything the painter draws for a span of frames. Equal scenes paint identically. */
export interface Scene {
  readonly title?: SceneTitle;
  readonly tiles: readonly SceneTile[];
  readonly reactions: readonly SceneReaction[];
}

/** Frames [startFrame, endFrame) share one scene. */
export interface SceneSpan {
  readonly startFrame: number;
  readonly endFrame: number;
  readonly sceneKey: string;
  readonly scene: Scene;
}

export interface VideoPlacement {
  readonly sourceId: string;
  readonly rect: Rect;
  readonly fit: VideoFit;
}

/** Frames [startFrame, endFrame) share one video placement, so one FFmpeg run can compose them. */
export interface VideoSegment {
  readonly startFrame: number;
  readonly endFrame: number;
  readonly placements: readonly VideoPlacement[];
  readonly spans: readonly SceneSpan[];
}

export interface SceneSize {
  readonly width: number;
  readonly height: number;
}

export interface SceneSources {
  readonly timeline: RecordingPresentationTimelineV1;
  readonly media: DecodedMediaIndexV1;
  readonly speech: Speech;
  /** When the Recording began, for the date in its opening. */
  readonly startedAtMs: number;
}

const FIRST_FRAME_HOLD_MS = 2_000;
/** The opening covers the first pictures and adds no time, so the transcript still lines up. */
const OPENING_MS = 3_000;
const SHORTEST_WITH_OPENING_MS = 10_000;
const DESIGN_WIDTH = 1_280;
const OPENING_FACES = 6;
const OPENING_FACE_SIZE = 72;
const OPENING_FACE_GAP = 12;

export function frameCountFor(durationMs: number, fps: number): number {
  return Math.ceil((durationMs * fps) / 1_000);
}

function frameTimeMs(frame: number, fps: number): number {
  return Math.floor((frame * 1_000) / fps);
}

/**
 * One forward pass over the timeline. Every instant where the picture can
 * change becomes a frame boundary; between boundaries the scene is constant,
 * so each span is projected once instead of once per frame.
 */
export function buildSceneSpans(sources: SceneSources, fps: number, size: SceneSize): readonly SceneSpan[] {
  const { timeline, media, speech } = sources;
  const frameCount = frameCountFor(timeline.clock.durationMs, fps);
  const openingMs = timeline.clock.durationMs >= SHORTEST_WITH_OPENING_MS ? OPENING_MS : 0;
  const boundaries = changeFrames([...changeTimes(timeline, media, speech), openingMs], fps, frameCount);
  const visualSources = new Map(media.sources.filter((source): source is DecodedVisualSourceV1 => source.kind !== "microphone").map((source) => [source.sourceId, source]));
  const cursor = createRecordingPresentationCursor(timeline);
  const speechAt = createSpeechCursor(speech);
  const spans: SceneSpan[] = [];
  for (const [index, startFrame] of boundaries.entries()) {
    const endFrame = boundaries[index + 1] ?? frameCount;
    const snapshot = cursor.at(frameTimeMs(startFrame, fps));
    const room = roomAt(snapshot, speechAt(snapshot.elapsedMs), (sourceId) => videoAvailable(visualSources.get(sourceId), snapshot.elapsedMs));
    const opening = snapshot.elapsedMs < openingMs;
    const scene = opening || room.people.length === 0 ? titleScene(room, size, opening ? openingDetail(sources) : undefined) : roomScene(room, size);
    appendSceneSpan(spans, { startFrame, endFrame, sceneKey: JSON.stringify(scene), scene });
  }
  return spans;
}

function appendSceneSpan(spans: SceneSpan[], span: SceneSpan): void {
  const previous = spans.at(-1);
  if (previous?.sceneKey === span.sceneKey) spans[spans.length - 1] = { ...previous, endFrame: span.endFrame };
  else spans.push(span);
}

export function groupVideoSegments(spans: readonly SceneSpan[]): readonly VideoSegment[] {
  const segments: VideoSegment[] = [];
  let currentKey: string | undefined;
  for (const span of spans) {
    const placements = videoPlacements(span.scene);
    const key = JSON.stringify(placements);
    const current = segments.at(-1);
    if (current !== undefined && key === currentKey) {
      segments[segments.length - 1] = { ...current, endFrame: span.endFrame, spans: [...current.spans, span] };
    } else {
      segments.push({ startFrame: span.startFrame, endFrame: span.endFrame, placements, spans: [span] });
      currentKey = key;
    }
  }
  return segments;
}

function videoPlacements(scene: Scene): readonly VideoPlacement[] {
  const placements: VideoPlacement[] = [];
  for (const tile of [...(scene.title?.faces ?? []), ...scene.tiles]) {
    if ("video" in tile && tile.video !== undefined) placements.push({ sourceId: tile.video.sourceId, rect: tile.rect, fit: tile.video.fit });
  }
  return placements;
}

function changeFrames(times: readonly number[], fps: number, frameCount: number): readonly number[] {
  const frames = new Set<number>();
  for (const time of times) {
    const frame = Math.ceil((time * fps) / 1_000);
    if (frame >= 0 && frame < frameCount) frames.add(frame);
  }
  return [...frames].sort((left, right) => left - right);
}

function changeTimes(timeline: RecordingPresentationTimelineV1, media: DecodedMediaIndexV1, speech: Speech): readonly number[] {
  const times = [0];
  for (const event of timeline.events) {
    times.push(event.atMs);
    if (event.kind === "reaction_added") times.push(event.reaction.expiresAtMs);
  }
  for (const reaction of timeline.initial.reactions) times.push(reaction.expiresAtMs);
  for (const source of media.sources) times.push(source.startMs, source.endMs);
  for (const gap of media.discontinuities) times.push(gap.startMs, gap.endMs);
  for (const interval of speech.speaking) times.push(interval.startMs, interval.endMs);
  for (const turn of speech.turns) times.push(turn.startMs);
  return times;
}

function videoAvailable(source: DecodedVisualSourceV1 | undefined, elapsedMs: number): boolean {
  if (source === undefined || elapsedMs >= source.endMs) return false;
  // Only fill the recording's startup gap; timeline visibility still controls
  // later joins, camera toggles, and screen shares.
  if (elapsedMs < source.startMs) return source.startMs <= FIRST_FRAME_HOLD_MS;
  // Recorded damage freezes the source; visibility still comes from the timeline.
  return true;
}

interface SpeechMoment {
  readonly speaking: ReadonlySet<string>;
  /** People who have held the floor so far, the latest first. */
  readonly floor: readonly string[];
}

/** Reads speech forwards only, like the timeline cursor. Before anyone has spoken, the first person who will holds the floor. */
function createSpeechCursor({ speaking, turns }: Speech): (elapsedMs: number) => SpeechMoment {
  let floor: readonly string[] = turns.slice(0, 1).map((turn) => turn.participantId);
  let nextTurn = 0;
  let nextInterval = 0;
  let heard: Speech["speaking"] = [];
  return (elapsedMs) => {
    for (; turns[nextTurn] !== undefined && turns[nextTurn]!.startMs <= elapsedMs; nextTurn += 1) {
      const { participantId } = turns[nextTurn]!;
      floor = [participantId, ...floor.filter((id) => id !== participantId)];
    }
    for (; speaking[nextInterval] !== undefined && speaking[nextInterval]!.startMs <= elapsedMs; nextInterval += 1) heard = [...heard, speaking[nextInterval]!];
    heard = heard.filter((interval) => interval.endMs > elapsedMs);
    return { speaking: new Set(heard.map((interval) => interval.participantId)), floor };
  };
}

interface Person {
  readonly participant: SceneParticipant;
  readonly video?: SceneVideo;
}

/** Who is in the room at one moment, the most visible people first. */
interface Room {
  readonly snapshot: RecordingPresentationSnapshotV1;
  readonly people: readonly Person[];
  readonly shared: SharedView | undefined;
  readonly floorId: string | undefined;
}

type SharedView = { readonly kind: "whiteboard"; readonly stateAssetId: string; readonly revision: number } | { readonly kind: "screen_share"; readonly participant: SceneParticipant; readonly video?: SceneVideo };

function roomAt(snapshot: RecordingPresentationSnapshotV1, speech: SpeechMoment, available: (sourceId: string) => boolean): Room {
  const joined = snapshot.participants.filter((participant) => participant.joined).sort((left, right) => left.joinOrdinal - right.joinOrdinal || left.id.localeCompare(right.id));
  const cameras = new Map(snapshot.media.filter((source) => source.visible && source.kind === "camera").map((source) => [source.participantId, source.sourceId]));
  const everyone = joined.map((participant): Person => {
    const cameraId = cameras.get(participant.id);
    const showsCamera = participant.cameraEnabled && cameraId !== undefined && available(cameraId);
    return { participant: sceneParticipant(participant, speech), ...(showsCamera ? { video: { sourceId: cameraId, fit: "cover" } } : {}) };
  });
  const people = [...everyone.filter((person) => person.video !== undefined), ...everyone.filter((person) => person.video === undefined)];
  const present = new Set(people.map(({ participant }) => participant.id));
  return { snapshot, people, shared: sharedView(snapshot, people, available), floorId: speech.floor.find((id) => present.has(id)) };
}

function sharedView({ sharedContent, media }: RecordingPresentationSnapshotV1, people: readonly Person[], available: (sourceId: string) => boolean): SharedView | undefined {
  if (sharedContent.kind === "whiteboard") return { kind: "whiteboard", stateAssetId: sharedContent.stateAssetId, revision: sharedContent.revision };
  if (sharedContent.kind !== "screen_share") return undefined;
  const { participantId, sourceId } = sharedContent;
  const owner = people.find(({ participant }) => participant.id === participantId);
  if (owner === undefined || !media.some((source) => source.visible && source.sourceId === sourceId)) return undefined;
  return { kind: "screen_share", participant: owner.participant, ...(available(sourceId) ? { video: { sourceId, fit: "contain" } } : {}) };
}

/** Shared content, or whoever holds the floor, gets the big area; everyone else sits in the column. */
function roomScene({ snapshot, people, shared, floorId }: Room, size: SceneSize): Scene {
  const scale = size.width / DESIGN_WIDTH;
  const onCanvas = (rect: Rect): Rect => evenRect({ x: rect.x * scale, y: rect.y * scale, width: rect.width * scale, height: rect.height * scale });
  const speaker = shared === undefined ? (people.find(({ participant }) => participant.id === floorId) ?? people[0]) : undefined;
  const others = people.filter((person) => person !== speaker);
  const { main, column, more } = layoutWithSpeaker(others, floorId, size, shared !== undefined);
  const tiles: SceneTile[] = [];
  if (shared !== undefined) tiles.push({ ...shared, rect: onCanvas(main) });
  if (speaker !== undefined) tiles.push(personTile(speaker, onCanvas(main), true));
  for (const { id, rect } of column) tiles.push(personTile(others.find(({ participant }) => participant.id === id)!, onCanvas(rect), false));
  if (more !== undefined) tiles.push({ kind: "more", rect: onCanvas(more.rect), count: more.count });
  const reactions = [...snapshot.reactions].sort((left, right) => left.occurredAtMs - right.occurredAtMs || left.id.localeCompare(right.id)).map(({ value, displayName }) => ({ value, displayName }));
  return { tiles, reactions };
}

/** A full column still seats the person talking, in its last place. */
function layoutWithSpeaker(people: readonly Person[], floorId: string | undefined, size: SceneSize, sharesContent: boolean) {
  const seats = people.map(({ participant, video }) => ({ id: participant.id, camera: video !== undefined }));
  const layout = (order: typeof seats) => recordingLayout(DESIGN_WIDTH, (size.height * DESIGN_WIDTH) / size.width, order, sharesContent);
  const first = layout(seats);
  const speaker = seats.find((seat) => seat.id === floorId);
  if (first.more === undefined || speaker === undefined || first.column.some((tile) => tile.id === floorId)) return first;
  const rest = seats.filter((seat) => seat !== speaker);
  return layout([...rest.slice(0, Math.max(0, first.column.length - 1)), speaker, ...rest.slice(Math.max(0, first.column.length - 1))]);
}

function personTile({ participant, video }: Person, rect: Rect, prominent: boolean): SceneTile {
  return { kind: "participant", rect, participant, prominent, ...(video === undefined ? {} : { video }) };
}

function titleScene({ snapshot, people }: Room, size: SceneSize, detail: string | undefined): Scene {
  const scale = size.width / DESIGN_WIDTH;
  const shown = people.slice(0, OPENING_FACES);
  const step = OPENING_FACE_SIZE + OPENING_FACE_GAP;
  const left = (DESIGN_WIDTH - (shown.length * step - OPENING_FACE_GAP)) / 2;
  const top = size.height / scale / 2 - 112;
  const faces = shown.map(({ participant, video }, index): SceneFace => {
    const rect = evenRect({ x: (left + index * step) * scale, y: top * scale, width: OPENING_FACE_SIZE * scale, height: OPENING_FACE_SIZE * scale });
    return { rect, participant: { ...participant, speaking: false, handRaised: false }, ...(video === undefined ? {} : { video }) };
  });
  const { name, logoAssetId } = snapshot.space;
  return { title: { name, faces, ...(detail === undefined ? {} : { detail }), ...(logoAssetId === undefined ? {} : { logoAssetId }) }, tiles: [], reactions: [] };
}

function openingDetail({ timeline, startedAtMs }: SceneSources): string {
  const { locale, timeZone } = timeline.initial.profile;
  const part = (options: Intl.DateTimeFormatOptions): string => new Intl.DateTimeFormat(locale, { timeZone, ...options }).format(startedAtMs);
  const minutes = Math.round(timeline.clock.durationMs / 60_000);
  const hours = Math.floor(minutes / 60);
  const length = [hours > 0 ? `${hours}h` : "", minutes % 60 > 0 ? `${minutes % 60}m` : ""].filter(Boolean).join(" ");
  return [`${part({ weekday: "long" })} ${part({ day: "numeric" })} ${part({ month: "long" })}`, length].filter(Boolean).join(" · ");
}

function sceneParticipant(participant: RecordingPresentationParticipantV1, speech: SpeechMoment): SceneParticipant {
  return {
    id: participant.id,
    displayName: participant.displayName,
    handRaised: participant.handRaised,
    speaking: speech.speaking.has(participant.id),
    ...(participant.avatarAssetId === undefined ? {} : { avatarAssetId: participant.avatarAssetId }),
  };
}

// 4:2:0 video has one chroma sample per 2×2 block, so tiles on even pixels line
// the video up exactly with the transparent hole the painter leaves for it.
function evenRect(rect: Rect): Rect {
  const x = even(rect.x);
  const y = even(rect.y);
  return { x, y, width: Math.max(2, even(rect.x + rect.width) - x), height: Math.max(2, even(rect.y + rect.height) - y) };
}

function even(value: number): number {
  return Math.round(value / 2) * 2;
}

/**
 * Cuts long segments into pieces that can be drawn at the same time. A segment
 * showing one of `slowSources` stays whole, because reaching the start of each
 * piece would decode that source again from an earlier keyframe.
 */
export function splitVideoSegments(segments: readonly VideoSegment[], maxFrames: number, slowSources: ReadonlySet<string>): readonly VideoSegment[] {
  return segments.flatMap((segment) => {
    if (segment.placements.some((placement) => slowSources.has(placement.sourceId))) return [segment];
    const count = Math.ceil((segment.endFrame - segment.startFrame) / maxFrames);
    return Array.from({ length: count }, (_, index) => {
      const startFrame = segment.startFrame + index * maxFrames;
      const endFrame = Math.min(segment.endFrame, startFrame + maxFrames);
      const spans = segment.spans.filter((span) => span.startFrame < endFrame && span.endFrame > startFrame).map((span) => ({ ...span, startFrame: Math.max(span.startFrame, startFrame), endFrame: Math.min(span.endFrame, endFrame) }));
      return { ...segment, startFrame, endFrame, spans };
    });
  });
}
