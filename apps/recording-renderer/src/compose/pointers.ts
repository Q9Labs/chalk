import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { createCanvas } from "@napi-rs/canvas";
import { LASER_TRAIL_MS, paintAnnotation, type AnnotationPresence } from "@q9labsai/chalk-screen-annotation";
import type { AnnotationGeometry } from "./annotation-timeline.js";
import type { Rect } from "./layout.js";
import type { PointerSample, PointerTrack } from "./live-moments.js";
import { pageRect } from "./page-rect.js";
import type { SceneSpan, SceneTile } from "./scene.js";
import type { VideoSegment } from "./segments.js";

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
  const { samples } = track;
  let next = 0;
  let origin = { x: 0, y: 0 };
  let moves = 0;
  for (const span of segment.spans) {
    for (let frame = span.startFrame; frame < span.endFrame; frame += 1) {
      const atMs = Math.floor((frame * 1_000) / fps);
      while (next < samples.length && samples[next]!.atMs <= atMs) next += 1;
      const latest = samples[next - 1];
      if (latest === undefined || atMs - latest.atMs >= BOARD_POINTER_MS) continue;
      const surface = await surfaceAt(span, frame, geometry, track, pageSize);
      if (surface === undefined || (surface.laser && atMs - latest.atMs >= LASER_TRAIL_MS)) continue;
      const point = surface.place(latest);
      const at = { x: surface.rect.x + (point.x / UNITS) * surface.rect.width, y: surface.rect.y + (point.y / UNITS) * surface.rect.height };
      if (at.x < surface.clip.x || at.y < surface.clip.y || at.x > surface.clip.x + surface.clip.width || at.y > surface.clip.y + surface.clip.height) continue;
      const trail = surface.laser ? samples.slice(Math.max(0, next - 16), next).filter((sample) => sample.atMs > atMs - LASER_TRAIL_MS) : [];
      if (frames.length === 0 || !holds(origin, at)) {
        if ((moves += 1) > MOST_MOVES) return frames;
        // The picture is 4:2:0, so an overlay can only start on an even pixel.
        origin = { x: 2 * Math.round((at.x - PATCH.width / 2) / 2), y: 2 * Math.round((at.y - PATCH.height / 2) / 2) };
      }
      frames.push({
        frame: frame - segment.startFrame,
        origin,
        atMs,
        surface,
        presence: {
          author: { participant_id: track.participantId, display_name: track.name, color: track.color },
          cursor: { point, tool: surface.laser ? "pointer" : "ink" },
          draft: null,
          server_at_ms: latest.atMs,
          expires_at_ms: Number.POSITIVE_INFINITY,
          laserTrail: trail.map((sample) => ({ point: surface.place(sample), atMs: sample.atMs })),
        },
      });
    }
  }
  return frames;
}

function holds(origin: PointerFrame["origin"], at: { readonly x: number; readonly y: number }): boolean {
  const x = at.x - origin.x;
  const y = at.y - origin.y;
  return x >= PATCH_EDGE.left && x <= PATCH.width - PATCH_EDGE.right && y >= PATCH_EDGE.top && y <= PATCH.height - PATCH_EDGE.bottom;
}

async function surfaceAt(span: SceneSpan, frame: number, geometry: readonly AnnotationGeometry[], { surface }: PointerTrack, pageSize: PointerInputs["pageSize"]): Promise<Surface | undefined> {
  const [tile] = span.scene.tiles;
  if (tile === undefined) return undefined;
  if (surface.kind === "page" && tile.kind === "document" && tile.pageAssetId === surface.pageAssetId) return { rect: pageRect(await pageSize(tile.pageAssetId), tile.rect, tile.view), clip: tile.rect, laser: true, place: samePlace };
  if (surface.kind === "screen" && tile.kind === "screen_share" && tile.video !== undefined && tile.participant.id === surface.sharerId) {
    const content = geometry.findLast((item) => item.frame <= frame)?.content;
    return content === undefined ? undefined : { rect: content, clip: content, laser: true, place: samePlace };
  }
  return surface.kind === "whiteboard" && tile.kind === "whiteboard" ? boardSurface(tile) : undefined;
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
