import type { Rect, Scene, SceneSpan, VideoFit } from "./scene.js";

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
