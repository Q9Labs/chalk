import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { createCanvas } from "@napi-rs/canvas";
import { LASER_TRAIL_MS, paintAnnotation, type AnnotationPresence } from "@q9labsai/chalk-screen-annotation";
import type { AnnotationGeometry } from "./annotation-timeline.js";
import type { Rect } from "./layout.js";
import type { PointerSample, PointerTrack } from "./live-moments.js";
import { pageRect } from "./page-rect.js";
import type { SceneTile } from "./scene.js";
import type { VideoSegment } from "./segments.js";
import { overlaps } from "./whiteboard-camera.js";

/** One person's pointer through a segment: a picture for every frame, and where to put it. */
export interface PointerOverlay {
  readonly path: string;
  /** Top left corner by frame, given only where it changes. Frames count from the segment's start. */
  readonly moves: readonly { readonly frame: number; readonly x: number; readonly y: number }[];
}

export interface PointerInputs {
  readonly tracks: readonly PointerTrack[];
  readonly fps: number;
  readonly pageSize: (pageAssetId: string) => Promise<{ readonly width: number; readonly height: number }>;
}

/** Room for a dot, its tail and a first name. Drawing only this much keeps a moving pointer cheap. */
const PATCH = { width: 512, height: 288 } as const;
/** The patch stays put until the pointer comes this near its edge. The right side also has to hold the name. */
const PATCH_EDGE = { left: 40, top: 40, right: 160, bottom: 60 } as const;
/** FFmpeg takes every move in one argument, and Linux limits its length. Only a segment that cannot be split comes near this. */
const MOST_MOVES = 1_500;
const MOST_POINTERS = 4;
const MOST_TRAIL = 16;
/** A whiteboard pointer has no tail, so it stays a moment after it stops. */
const BOARD_POINTER_MS = 1_500;
const UNITS = 65_535;

/** Where a surface lies in the picture. `place` maps a sample to 0 to 65,535 across `rect`. */
interface Surface {
  readonly rect: Rect;
  readonly clip: Rect;
  readonly laser: boolean;
  readonly place: (sample: PointerSample) => { readonly x: number; readonly y: number };
}

/** Whether anyone points at the screen shared by this source's owner during the segment, so its place in the picture must be measured. */
export function pointedScreen(segment: VideoSegment, tracks: readonly PointerTrack[], fps: number): string | undefined {
  const [startMs, endMs] = segmentTimes(segment, fps);
  for (const { scene } of segment.spans) {
    const tile = scene.tiles.find((item) => item.kind === "screen_share");
    if (tile?.video === undefined) continue;
    if (tracks.some(({ surface, samples }) => surface.kind === "screen" && surface.sharerId === tile.participant.id && anySample(samples, startMs, endMs))) return tile.video.sourceId;
  }
  return undefined;
}

export async function drawPointers(segment: VideoSegment, geometry: readonly AnnotationGeometry[], { tracks, fps, pageSize }: PointerInputs, pathPrefix: string): Promise<readonly PointerOverlay[]> {
  const [startMs, endMs] = segmentTimes(segment, fps);
  const active = tracks.filter(({ samples }) => anySample(samples, startMs - BOARD_POINTER_MS, endMs));
  if (active.length === 0) return [];
  const overlays: PointerOverlay[] = [];
  for (const track of active) {
    if (overlays.length === MOST_POINTERS) break;
    const frames = await pointerFrames(segment, geometry, track, fps, pageSize);
    if (frames.length === 0) continue;
    const path = join(`${pathPrefix}-${overlays.length}.pngs`);
    await writeFile(path, await pictures(frames, segment.endFrame - segment.startFrame), { mode: 0o600 });
    overlays.push({ path, moves: frames.map(({ frame, origin }) => ({ frame, x: origin.x, y: origin.y })).filter((move, index, all) => index === 0 || move.x !== all[index - 1]!.x || move.y !== all[index - 1]!.y) });
  }
  return overlays;
}

interface PointerFrame {
  readonly frame: number;
  readonly origin: { readonly x: number; readonly y: number };
  readonly atMs: number;
  readonly surface: Surface;
  readonly presence: AnnotationPresence;
}

async function pointerFrames(segment: VideoSegment, geometry: readonly AnnotationGeometry[], track: PointerTrack, fps: number, pageSize: PointerInputs["pageSize"]): Promise<readonly PointerFrame[]> {
  const frames: PointerFrame[] = [];
  const samplesAt = createTail(track.samples);
  let origin: PointerFrame["origin"] | undefined;
  let moves = 0;
  for (const { tile, frame } of framesOf(segment)) {
    const atMs = Math.floor((frame * 1_000) / fps);
    const samples = samplesAt(atMs);
    const surface = samples.length === 0 ? undefined : await surfaceAt(tile, frame, geometry, track, pageSize);
    const shown = surface === undefined ? undefined : pointerOn(surface, samples, atMs);
    if (surface === undefined || shown === undefined) continue;
    if (origin === undefined || !holds(origin, shown.at)) {
      if ((moves += 1) > MOST_MOVES) return frames;
      // The picture is 4:2:0, so an overlay can only start on an even pixel.
      origin = { x: 2 * Math.round((shown.at.x - PATCH.width / 2) / 2), y: 2 * Math.round((shown.at.y - PATCH.height / 2) / 2) };
    }
    const author = { participant_id: track.participantId, display_name: track.name, color: track.color };
    frames.push({ frame: frame - segment.startFrame, origin, atMs, surface, presence: { author, draft: null, expires_at_ms: Number.POSITIVE_INFINITY, ...shown.presence } });
  }
  return frames;
}

/** The big tile of every frame. The class's name on its own has none, so nobody points there. */
function* framesOf(segment: VideoSegment): Generator<{ readonly tile: SceneTile; readonly frame: number }> {
  for (const span of segment.spans) {
    const [tile] = span.scene.tiles;
    for (let frame = span.startFrame; tile !== undefined && frame < span.endFrame; frame += 1) yield { tile, frame };
  }
}

/** The newest samples at a time that only moves forward, or none once the pointer rests. */
function createTail(samples: readonly PointerSample[]): (atMs: number) => readonly PointerSample[] {
  let next = 0;
  return (atMs) => {
    while (next < samples.length && samples[next]!.atMs <= atMs) next += 1;
    const latest = samples[next - 1];
    return latest === undefined || atMs - latest.atMs >= BOARD_POINTER_MS ? [] : samples.slice(Math.max(0, next - MOST_TRAIL), next);
  };
}

/** Where the pointer lies in the picture and how it looks, unless it is outside what the surface shows. */
function pointerOn(surface: Surface, samples: readonly PointerSample[], atMs: number): { readonly at: { readonly x: number; readonly y: number }; readonly presence: Pick<AnnotationPresence, "cursor" | "server_at_ms" | "laserTrail"> } | undefined {
  const latest = samples.at(-1)!;
  const trail = surface.laser ? samples.filter((sample) => sample.atMs > atMs - LASER_TRAIL_MS) : [];
  const { rect, clip } = surface;
  const point = surface.place(latest);
  const at = { x: rect.x + (point.x / UNITS) * rect.width, y: rect.y + (point.y / UNITS) * rect.height };
  if ((surface.laser && trail.length === 0) || !overlaps(clip, { ...at, width: 0, height: 0 })) return undefined;
  return { at, presence: { cursor: { point, tool: surface.laser ? "pointer" : "ink" }, server_at_ms: latest.atMs, laserTrail: trail.map((sample) => ({ point: surface.place(sample), atMs: sample.atMs })) } };
}

function holds(origin: PointerFrame["origin"], at: { readonly x: number; readonly y: number }): boolean {
  const x = at.x - origin.x;
  const y = at.y - origin.y;
  return x >= PATCH_EDGE.left && x <= PATCH.width - PATCH_EDGE.right && y >= PATCH_EDGE.top && y <= PATCH.height - PATCH_EDGE.bottom;
}

async function surfaceAt(tile: SceneTile, frame: number, geometry: readonly AnnotationGeometry[], { surface }: PointerTrack, pageSize: PointerInputs["pageSize"]): Promise<Surface | undefined> {
  if (surface.kind === "page" && tile.kind === "document") return surface.pageAssetId === tile.pageAssetId ? pageSurface(tile, await pageSize(tile.pageAssetId)) : undefined;
  if (surface.kind === "whiteboard" && tile.kind === "whiteboard") return boardSurface(tile);
  return surface.kind === "screen" && tile.kind === "screen_share" ? screenSurface(tile, surface.sharerId, geometry.findLast((item) => item.frame <= frame)?.content) : undefined;
}

function pageSurface({ rect, view }: Extract<SceneTile, { readonly kind: "document" }>, size: Awaited<ReturnType<PointerInputs["pageSize"]>>): Surface {
  return { rect: pageRect(size, rect, view), clip: rect, laser: true, place: samePlace };
}

function screenSurface({ participant, video }: Extract<SceneTile, { readonly kind: "screen_share" }>, sharerId: string, content: Rect | undefined): Surface | undefined {
  if (video === undefined || participant.id !== sharerId || content === undefined) return undefined;
  return { rect: content, clip: content, laser: true, place: samePlace };
}

function samePlace({ x, y }: PointerSample): { readonly x: number; readonly y: number } {
  return { x, y };
}

function boardSurface({ rect, board }: Extract<SceneTile, { readonly kind: "whiteboard" }>): Surface | undefined {
  if (board === undefined) return undefined;
  const { view } = board;
  return { rect, clip: rect, laser: false, place: ({ x, y }) => ({ x: ((x - view.x) / view.width) * UNITS, y: ((y - view.y) / view.height) * UNITS }) };
}

/** One PNG per frame of the segment, end to end, which FFmpeg reads as a video. */
async function pictures(frames: readonly PointerFrame[], count: number): Promise<Buffer> {
  const canvas = createCanvas(PATCH.width, PATCH.height);
  const context = canvas.getContext("2d");
  const blank = await canvas.encode("png");
  const files = Array.from({ length: count }, () => blank);
  for (const { frame, origin, atMs, surface, presence } of frames) {
    context.clearRect(0, 0, PATCH.width, PATCH.height);
    const inPatch = (rect: Rect): Rect => ({ ...rect, x: rect.x - origin.x, y: rect.y - origin.y });
    paintAnnotation(context, { rect: inPatch(surface.rect), clip: inPatch(surface.clip), marks: [], presence: [presence], namePens: {}, nowMs: atMs });
    files[frame] = await canvas.encode("png");
  }
  return Buffer.concat(files);
}

function segmentTimes(segment: VideoSegment, fps: number): readonly [number, number] {
  return [(segment.startFrame * 1_000) / fps, (segment.endFrame * 1_000) / fps];
}

function anySample(samples: readonly PointerSample[], startMs: number, endMs: number): boolean {
  return samples.some(({ atMs }) => atMs >= startMs && atMs < endMs);
}
