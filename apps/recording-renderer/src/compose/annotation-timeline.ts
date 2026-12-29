import type { ScreenAnnotationMark } from "@q9labsai/chalk-client";
import { ACTIVE_MARKS_V1, type AnnotationChange, type BoundAnnotationLayer } from "./annotation-sidecar.js";
import type { Rect, SceneSpan, SceneTile } from "./scene.js";
import type { VideoSegment } from "./segments.js";

const FADE_OUT_MS_V1 = 600;

/** One stretch of ink on one surface: what was there at the start, then every change. */
export interface InkLayer {
  /** Whose surface it is. Only their ink shows while drawing is paused. */
  readonly sharerId: string;
  readonly initial: { readonly atMs: number; readonly paused: boolean; readonly marks: readonly ScreenAnnotationMark[] };
  readonly changes: readonly { readonly atMs: number; readonly change: AnnotationChange }[];
  readonly closedAtMs: number;
}

export interface Ink {
  readonly marks: readonly ScreenAnnotationMark[];
  readonly atMs: number;
}

export interface AnnotationOverlay extends Ink {
  readonly content: Rect;
}

export interface AnnotationGeometry {
  readonly frame: number;
  readonly content: Rect;
}

interface LayerCursor<Layer extends InkLayer = InkLayer> {
  readonly layer: Layer;
  readonly at: (atMs: number) => { readonly marks: readonly ScreenAnnotationMark[]; readonly appearance: string };
}

export function createAnnotationTimeline(layers: readonly BoundAnnotationLayer[], fps: number) {
  const bySource = indexAnnotationLayers(layers);
  const firstFrame = (atMs: number): number => Math.ceil((atMs * fps) / 1_000);
  return {
    sourceFor(segment: VideoSegment) {
      return firstShareSource(segment, (sourceId) => bySource.get(sourceId)?.some(({ layer }) => overlapsSegment(layer, segment, firstFrame)) === true);
    },
    apply(segment: VideoSegment, sourceId: string, decodedStartMs: number, geometry: readonly AnnotationGeometry[]): VideoSegment {
      const cursors = bySource.get(sourceId) ?? [];
      const startFrame = Math.max(segment.startFrame, firstFrame(decodedStartMs));
      const frames = annotationFrames(cursors, geometry, startFrame, segment.endFrame, firstFrame);
      const nextBoundary = advanceOver(frames, (frame) => frame);
      const nextGeometry = advanceOver(geometry, (item) => item.frame, 1);
      const nextCursor = advanceOver(cursors, ({ layer }) => layer.closedAtMs);
      const spans = subdivideSpans(segment.spans, (span, frame) => {
        const boundary = nextBoundary(frame);
        const rect = geometry[nextGeometry(frame) - 1]?.content;
        const endFrame = Math.min(span.endFrame, frames[boundary] ?? span.endFrame);
        const atMs = Math.floor((frame * 1_000) / fps);
        const cursor = cursors[nextCursor(atMs)];
        const visible = frame >= startFrame ? cursor?.at(atMs) : undefined;
        return withAnnotation({ ...span, startFrame: frame, endFrame }, sourceId, atMs, rect, visible, cursor?.layer.layer.layer_id);
      });
      return { ...segment, spans };
    },
  };
}

type ScreenLayer = BoundAnnotationLayer & InkLayer;

/** Puts the writing on presented pages into the spans that show them, one span per change in the ink. */
export function writeOnPages(spans: readonly SceneSpan[], pageInk: ReadonlyMap<string, readonly InkLayer[]>, fps: number): readonly SceneSpan[] {
  if (pageInk.size === 0) return spans;
  const firstFrame = (atMs: number): number => Math.ceil((atMs * fps) / 1_000);
  const cursors = new Map([...pageInk].map(([pageAssetId, layers]) => [pageAssetId, layers.map(createLayerCursor)]));
  const result: SceneSpan[] = [];
  for (let from = 0; from < spans.length; ) {
    const pageAssetId = pageOf(spans[from]!);
    let to = from + 1;
    while (to < spans.length && pageOf(spans[to]!) === pageAssetId) to += 1;
    const stretch = spans.slice(from, to);
    const layers = pageAssetId === undefined ? undefined : cursors.get(pageAssetId);
    for (const span of layers === undefined ? stretch : inkedSpans(stretch, layers, fps, firstFrame)) appendSpan(result, span);
    from = to;
  }
  return result;
}

function pageOf(span: SceneSpan): string | undefined {
  return span.scene.tiles.find((tile) => tile.kind === "document")?.pageAssetId;
}

function inkedSpans(spans: readonly SceneSpan[], layers: readonly LayerCursor[], fps: number, firstFrame: (atMs: number) => number): readonly SceneSpan[] {
  const startFrame = spans[0]!.startFrame;
  const frames = annotationFrames(layers, [], startFrame, spans.at(-1)!.endFrame, firstFrame);
  const nextBoundary = advanceOver(frames, (frame) => frame);
  const nextLayer = advanceOver(layers, ({ layer }) => layer.closedAtMs);
  return subdivideSpans(spans, (span, frame) => {
    const endFrame = Math.min(span.endFrame, frames[nextBoundary(frame)] ?? span.endFrame);
    const atMs = Math.floor((frame * 1_000) / fps);
    const index = nextLayer(atMs);
    const slice = { ...span, startFrame: frame, endFrame };
    const visible = layers[index]?.at(atMs);
    if (!visible?.marks.length) return slice;
    const tiles = span.scene.tiles.map((tile) => (tile.kind === "document" ? { ...tile, ink: { marks: visible.marks, atMs } } : tile));
    return { ...slice, scene: { ...span.scene, tiles }, sceneKey: JSON.stringify([span.sceneKey, index, visible.appearance]) };
  });
}

function indexAnnotationLayers(layers: readonly BoundAnnotationLayer[]): Map<string, LayerCursor<ScreenLayer>[]> {
  const bySource = new Map<string, LayerCursor<ScreenLayer>[]>();
  for (const layer of layers.filter(hasRecordedMarks)) {
    const cursor = createLayerCursor({ ...layer, sharerId: layer.layer.sharer_id });
    for (const sourceId of layer.sourceIds) {
      const entries = bySource.get(sourceId) ?? [];
      entries.push(cursor);
      bySource.set(sourceId, entries);
    }
  }
  return bySource;
}

function hasRecordedMarks(layer: BoundAnnotationLayer): boolean {
  return !layer.layer.burned_in && (layer.initial.marks.length > 0 || layer.changes.some(({ change }) => change.kind === "upsert"));
}

function firstShareSource(segment: VideoSegment, eligible: (sourceId: string) => boolean): string | undefined {
  const first = segment.spans[0];
  const tile = first?.scene.tiles.find((tile): tile is Extract<SceneTile, { kind: "screen_share" }> => tile.kind === "screen_share" && tile.video !== undefined && eligible(tile.video.sourceId));
  return tile?.video?.sourceId;
}

function overlapsSegment(layer: BoundAnnotationLayer, segment: VideoSegment, firstFrame: (atMs: number) => number): boolean {
  return firstFrame(layer.closedAtMs) > segment.startFrame && firstFrame(layer.initial.atMs) < segment.endFrame;
}

function annotationFrames(cursors: readonly LayerCursor[], geometry: readonly AnnotationGeometry[], startFrame: number, endFrame: number, firstFrame: (atMs: number) => number): number[] {
  const boundaries = new Set<number>([startFrame, ...geometry.map((item) => item.frame)]);
  for (const { layer } of cursors) collectBoundaries(boundaries, layer, startFrame, endFrame, firstFrame);
  return [...boundaries].filter((frame) => frame >= startFrame && frame < endFrame).sort((left, right) => left - right);
}

/** Returns the position just beyond the reached boundaries, without rescanning expired entries. */
function advanceOver<T>(items: readonly T[], boundary: (item: T) => number, index = 0): (at: number) => number {
  return (at) => {
    while (index < items.length && boundary(items[index]!) <= at) index++;
    return index;
  };
}

function subdivideSpans(spans: readonly SceneSpan[], at: (span: SceneSpan, frame: number) => SceneSpan): SceneSpan[] {
  const result: SceneSpan[] = [];
  for (const span of spans) {
    for (let frame = span.startFrame; frame < span.endFrame; ) {
      const slice = at(span, frame);
      appendSpan(result, slice);
      frame = slice.endFrame;
    }
  }
  return result;
}

function withAnnotation(span: SceneSpan, sourceId: string, atMs: number, rect: Rect | undefined, visible: ReturnType<LayerCursor["at"]> | undefined, layerId: string | undefined): SceneSpan {
  if (!visible?.marks.length || rect === undefined) return span;
  const tiles = span.scene.tiles.map((tile) => (tile.kind === "screen_share" && tile.video?.sourceId === sourceId ? { ...tile, annotation: { content: rect, marks: visible.marks, atMs } } : tile));
  return { ...span, scene: { ...span.scene, tiles }, sceneKey: JSON.stringify([span.sceneKey, layerId, visible.appearance, rect]) };
}

function collectBoundaries(boundaries: Set<number>, layer: InkLayer, start: number, end: number, frameFor: (atMs: number) => number): void {
  const close = frameFor(layer.closedAtMs);
  const open = frameFor(layer.initial.atMs);
  if (open >= end || close <= start) return;
  boundaries.add(open);
  boundaries.add(close);
  const fade = (mark: ScreenAnnotationMark) => {
    if (mark.expires_at_ms === null) return;
    const stop = Math.min(close, end, frameFor(mark.expires_at_ms));
    const begin = Math.max(open, start, frameFor(mark.expires_at_ms - FADE_OUT_MS_V1));
    for (let frame = begin; frame <= stop; frame++) boundaries.add(frame);
  };
  layer.initial.marks.forEach(fade);
  collectChangeBoundaries(boundaries, layer.changes, frameFor, fade);
}

function collectChangeBoundaries(boundaries: Set<number>, changes: InkLayer["changes"], frameFor: (atMs: number) => number, fade: (mark: ScreenAnnotationMark) => void): void {
  for (const item of changes) {
    boundaries.add(frameFor(item.atMs));
    if (item.change.kind === "upsert") fade(item.change.mark);
  }
}

function createLayerCursor<Layer extends InkLayer>(layer: Layer): LayerCursor<Layer> {
  const marks = new Map(layer.initial.marks.map((mark) => [mark.draft.mark_id, mark]));
  let presentationVersion = 0;
  const dropExpired = (atMs: number) => {
    for (const [id, mark] of marks) {
      if (mark.expires_at_ms !== null && mark.expires_at_ms <= atMs) {
        marks.delete(id);
        presentationVersion++;
      }
    }
  };
  let paused = layer.initial.paused;
  let next = 0;
  let visible: readonly ScreenAnnotationMark[] = [];
  let cachedVersion = -1;

  const advanceMarks = (atMs: number) => {
    for (let item = layer.changes[next]; item && item.atMs <= atMs; item = layer.changes[next]) {
      next++;
      presentationVersion++;
      dropExpired(item.atMs);
      if (item.change.kind === "control") paused = item.change.paused;
      else applyMarkChange(marks, item.change);
    }
    dropExpired(atMs);
  };

  return {
    layer,
    at(atMs) {
      if (atMs < layer.initial.atMs || atMs >= layer.closedAtMs) return { marks: [], appearance: "" };
      advanceMarks(atMs);
      if (cachedVersion !== presentationVersion) {
        cachedVersion = presentationVersion;
        visible = [...marks.values()].filter((mark) => !paused || mark.author.participant_id === layer.sharerId);
      }
      return { marks: visible, appearance: appearanceAt(visible, atMs, presentationVersion) };
    },
  };
}

function applyMarkChange(marks: Map<string, ScreenAnnotationMark>, change: Exclude<AnnotationChange, { kind: "control" }>): void {
  switch (change.kind) {
    case "upsert":
      setActiveMark(marks, change.mark);
      break;
    case "remove":
      marks.delete(change.mark_id);
      break;
    case "clear":
      clearMarks(marks, change.participant_id);
      break;
  }
}

function setActiveMark(marks: Map<string, ScreenAnnotationMark>, mark: ScreenAnnotationMark): void {
  marks.set(mark.draft.mark_id, mark);
  if (marks.size > ACTIVE_MARKS_V1) throw new TypeError("recording annotation sidecar exceeds the active mark bound");
}
function clearMarks(marks: Map<string, ScreenAnnotationMark>, participantId: string | null): void {
  if (participantId === null) {
    marks.clear();
    return;
  }
  for (const [id, mark] of marks) {
    if (mark.author.participant_id === participantId) marks.delete(id);
  }
}

function appearanceAt(marks: readonly ScreenAnnotationMark[], atMs: number, version: number): string {
  const fading = marks.some((mark) => mark.expires_at_ms !== null && mark.expires_at_ms - atMs < FADE_OUT_MS_V1);
  return fading ? `${version}:${atMs}` : String(version);
}

export function appendSpan(spans: SceneSpan[], span: SceneSpan): void {
  const previous = spans.at(-1);
  if (previous?.sceneKey === span.sceneKey) spans[spans.length - 1] = { ...previous, endFrame: span.endFrame };
  else spans.push(span);
}
