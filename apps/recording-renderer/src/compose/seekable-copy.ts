import { COMMON_ARGS, inputThreadArgs, outputThreadArgs, seconds, type ComposeOutput } from "./plan.js";
import type { VideoPlacement } from "./segments.js";

// A track whose keyframes are far apart is slow to start in the middle of, so it is copied once with regular ones.

/**
 * Seconds of video decoded only to reach segment starts: each segment's input
 * seek decodes forward from the nearest earlier keyframe. Keyframes are sorted.
 */
function seekDecodeSeconds(keyframes: readonly number[], starts: readonly number[]): number {
  let total = 0;
  for (const start of starts) {
    let previous = 0;
    for (const keyframe of keyframes) {
      if (keyframe > start) break;
      previous = keyframe;
    }
    total += start - previous;
  }
  return total;
}

/**
 * Re-encoding a track at the size it is shown costs about two decodes of it
 * (four camera minutes: 10.3 s against 5 s), so it pays once the segments'
 * seeks would decode more than that.
 */
export function needsDenseKeyframes(keyframes: readonly number[], starts: readonly number[], durationSeconds: number): boolean {
  return seekDecodeSeconds(keyframes, starts) > 2 * durationSeconds;
}

/** ffprobe arguments that print one line per keyframe time; only keyframes are decoded. */
export function keyframeProbeArgs(path: string): readonly string[] {
  return ["-v", "error", "-select_streams", "v:0", "-skip_frame", "nokey", "-show_entries", "frame=pts_time,width,height", "-of", "csv=p=0", path];
}

export interface FrameSize {
  readonly width: number;
  readonly height: number;
}

/**
 * The largest size a track was recorded at, or undefined when its shape changes.
 * A camera that only steps between sizes keeps its shape; rounding each side to
 * whole pixels moves it slightly.
 */
export function copySizeFor(sizes: readonly FrameSize[]): FrameSize | undefined {
  const largest = sizes.reduce<FrameSize | undefined>((left, right) => (left === undefined || right.width * right.height > left.width * left.height ? right : left), undefined);
  if (largest === undefined) return undefined;
  const sameShape = sizes.every(({ width, height }) => Math.abs((largest.width * height) / largest.height - width) <= 2);
  return sameShape ? largest : undefined;
}

/** The recorded size, shrunk to the largest any tile shows it at and never enlarged. */
function shownSize(recorded: FrameSize, shown: readonly VideoPlacement[]): FrameSize {
  const scales = shown.map(({ rect, fit }) => {
    const sides = [rect.width / recorded.width, rect.height / recorded.height];
    return fit === "cover" ? Math.max(...sides) : Math.min(...sides);
  });
  const scale = Math.min(1, Math.max(...scales));
  const even = (side: number) => 2 * Math.ceil((side * scale) / 2);
  return { width: even(recorded.width), height: even(recorded.height) };
}

/**
 * Re-encodes a track at the size and rate the export shows it, with a keyframe
 * every 30 frames, so each segment seek decodes at most about two seconds.
 */
export function denseKeyframeArgs(inputPath: string, outputPath: string, output: ComposeOutput, recorded: FrameSize, shown: readonly VideoPlacement[], frozenDurationSeconds?: number): readonly string[] {
  // Materialize holds before seeking: a seek inside a sparse damaged span must
  // not jump to a future keyframe, nor lose the last image beyond input EOF.
  const size = shownSize(recorded, shown);
  const hold = frozenDurationSeconds === undefined ? "" : `tpad=stop_mode=clone:stop_duration=${seconds(frozenDurationSeconds)},`;
  const filter = `${hold}fps=${output.fps},scale=${size.width}:${size.height}`;
  return [
    ...COMMON_ARGS,
    ...inputThreadArgs(output),
    "-reinit_filter",
    "0",
    "-i",
    inputPath,
    "-map",
    "0:v:0",
    "-an",
    ...outputThreadArgs(output),
    "-vf",
    filter,
    ...(frozenDurationSeconds === undefined ? [] : ["-t", seconds(frozenDurationSeconds)]),
    "-fps_mode",
    frozenDurationSeconds === undefined ? "passthrough" : "cfr",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-crf",
    "16",
    "-g",
    "30",
    "-pix_fmt",
    "yuv420p",
    "-f",
    "matroska",
    outputPath,
  ];
}
