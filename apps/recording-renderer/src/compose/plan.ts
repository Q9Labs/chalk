import type { VideoEncoder } from "../generated/render-contract.js";
import type { VideoPlacement, VideoSegment } from "./scene.js";

export interface ComposeOutput {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly encoder: VideoEncoder;
  /** FFmpeg thread cap for every run; undefined lets FFmpeg use every core. */
  readonly threads?: number;
}

export interface PlannedSource {
  readonly path: string;
  readonly startMs: number;
  readonly changingSize?: boolean;
  /** A changing-size damaged source must fill holds before trimming a segment. */
  readonly decodeFromStartSeconds?: number;
}

const COMMON_ARGS = ["-hide_banner", "-nostdin", "-y", "-loglevel", "error"];

function encoderArgs(encoder: VideoEncoder): readonly string[] {
  // ultrafast measured SSIM 0.998 against medium at 2 Mb/s for about a third of
  // its CPU; the cost is roughly 14% larger files.
  if (encoder === "libx264") return ["-c:v", "libx264", "-preset", "ultrafast", "-profile:v", "high"];
  if (encoder === "h264_nvenc") return ["-c:v", "h264_nvenc", "-preset", "p4", "-profile:v", "high"];
  return ["-c:v", "h264_videotoolbox", "-allow_sw", "0", "-realtime", "0", "-profile:v", "high"];
}

// FFmpeg reads -threads per input and per output, so the cap has to be set on
// every decoder, the filter graph, and the encoder. Decoders and filters stay
// single-threaded under a cap: Episode-sized inputs gain little from threads.
function inputThreadArgs(output: ComposeOutput): readonly string[] {
  return output.threads === undefined ? [] : ["-threads", "1"];
}

function outputThreadArgs(output: ComposeOutput): readonly string[] {
  return output.threads === undefined ? [] : ["-filter_complex_threads", "1", "-threads", String(output.threads)];
}

function seconds(value: number): string {
  return value.toFixed(6);
}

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

/** An ffconcat list that shows each UI image for its span; the concat demuxer ignores the last duration unless the last file repeats. */
export function overlayListFor(segment: VideoSegment, overlayPath: (sceneKey: string) => string, fps: number, frameAccurate = false): string {
  const lines = ["ffconcat version 1.0"];
  const duration = overlayDuration(segment.startFrame, fps, frameAccurate);
  const fileLines = (sceneKey: string) => overlayFileLines(overlayPath(sceneKey), frameAccurate);
  for (const span of segment.spans) {
    lines.push(...fileLines(span.sceneKey), `duration ${seconds(duration(span.startFrame, span.endFrame))}`);
  }
  const last = segment.spans.at(-1);
  if (last !== undefined) lines.push(...fileLines(last.sceneKey));
  return `${lines.join("\n")}\n`;
}

function overlayFileLines(path: string, frameAccurate: boolean): readonly string[] {
  const file = `file '${escapeConcatPath(path)}'`;
  return frameAccurate ? [file, "option framerate 1000000"] : [file];
}

function overlayDuration(segmentStart: number, fps: number, frameAccurate: boolean): (start: number, end: number) => number {
  // The default PNG timebase is 25 Hz. On an annotated segment each ink
  // frame must land by its target timestamp rather than rounding to 40 ms.
  if (!frameAccurate) return (start, end) => (end - start) / fps;
  const microsecondsAt = (frame: number) => Math.floor(((frame - segmentStart) * 1_000_000) / fps);
  return (start, end) => (microsecondsAt(end) - microsecondsAt(start)) / 1_000_000;
}

export function segmentListFor(paths: readonly string[]): string {
  return `${["ffconcat version 1.0", ...paths.map((path) => `file '${escapeConcatPath(path)}'`)].join("\n")}\n`;
}

function escapeConcatPath(path: string): string {
  return path.replaceAll("'", "'\\''");
}

export function segmentArgs(segment: VideoSegment, sources: ReadonlyMap<string, PlannedSource>, overlayListPath: string, outputPath: string, output: ComposeOutput): readonly string[] {
  const frames = segment.endFrame - segment.startFrame;
  const startSeconds = segment.startFrame / output.fps;
  const args: string[] = [...COMMON_ARGS];
  for (const placement of segment.placements) {
    const source = sources.get(placement.sourceId);
    if (source === undefined) throw new TypeError(`composed video source ${placement.sourceId} has no decoded media`);
    args.push(...segmentInputArgs(source, segment, output));
  }
  args.push("-f", "concat", "-safe", "0", "-i", overlayListPath);
  const firstFrameHolds = new Map(segment.placements.map((placement) => [placement.sourceId, Math.max(0, sources.get(placement.sourceId)!.startMs / 1_000 - startSeconds)]));
  args.push(
    ...outputThreadArgs(output),
    "-filter_complex",
    segmentFilter(
      segment.placements,
      output,
      firstFrameHolds,
      new Map(
        segment.placements.flatMap((placement) => {
          const source = sources.get(placement.sourceId)!;
          return source.decodeFromStartSeconds === undefined ? [] : [[placement.sourceId, { duration: source.decodeFromStartSeconds, trim: Math.max(0, startSeconds - source.startMs / 1_000) }] as const];
        }),
      ),
      new Set(segment.placements.filter((placement) => sources.get(placement.sourceId)?.changingSize).map((placement) => placement.sourceId)),
    ),
    "-map",
    "[out]",
  );
  args.push("-frames:v", String(frames), "-r", String(output.fps), "-fps_mode", "cfr");
  // The final mux writes one timestamp per composed frame in packet order.
  args.push(...encoderArgs(output.encoder), "-bf", "0", "-b:v", "2M", "-maxrate", "3M", "-bufsize", "4M", "-pix_fmt", "yuv420p", "-an", "-f", "mpegts", outputPath);
  return args;
}

function segmentInputArgs(source: PlannedSource, segment: VideoSegment, output: ComposeOutput): readonly string[] {
  const offset = Math.max(0, segment.startFrame / output.fps - source.startMs / 1_000);
  // One extra frame of input keeps the last output frame from racing the source's end.
  const inputSeconds = (segment.endFrame - segment.startFrame + 1) / output.fps;
  const seek = source.decodeFromStartSeconds === undefined ? ["-ss", seconds(offset)] : [];
  return [...inputThreadArgs(output), "-reinit_filter", "0", ...seek, "-t", seconds(inputSeconds + (source.decodeFromStartSeconds === undefined ? 0 : offset)), "-i", source.path];
}

function videoCadence(fps: number, holdSeconds: number, hold?: { readonly duration: number; readonly trim: number }): string {
  // Shift real frames to their recording time, then let fps fill backward.
  // tpad would round a delay to input frames (a sparse share can be 1 fps).
  const offset = holdSeconds > 0 ? `+${seconds(holdSeconds)}/TB` : "";
  const cadence = holdSeconds > 0 ? `fps=${fps}:start_time=0` : `fps=${fps}`;
  const start = `setpts=PTS-STARTPTS${offset}`;
  if (hold === undefined) return `${start},${cadence}`;
  return `${start},tpad=stop_mode=clone:stop_duration=${seconds(hold.duration)},${cadence},trim=start=${seconds(hold.trim)},setpts=PTS-STARTPTS`;
}

function scaleContained(placement: VideoPlacement): string {
  const { width, height } = placement.rect;
  return `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2:eval=frame`;
}

/** Inspect the screen after the export's seek, holds, cadence and scaling, before padding. */
export function annotationGeometryArgs(source: PlannedSource, segment: VideoSegment, placement: VideoPlacement, output: ComposeOutput): readonly string[] {
  const start = segment.startFrame / output.fps - source.startMs / 1_000;
  const hold = source.decodeFromStartSeconds === undefined ? undefined : { duration: source.decodeFromStartSeconds, trim: Math.max(0, start) };
  const cadence = videoCadence(output.fps, Math.max(0, -start), hold);
  const frames = source.changingSize ? segment.endFrame - segment.startFrame : 1;
  return ["-hide_banner", "-nostdin", "-nostats", "-loglevel", "info", ...segmentInputArgs(source, segment, output), "-an", "-sn", "-vf", `${cadence},${scaleContained(placement)},showinfo=checksum=0`, "-frames:v", String(frames), "-f", "null", "-"];
}

function placementFit(placement: VideoPlacement, dynamicCover: boolean): string {
  const { width, height } = placement.rect;
  if (placement.fit !== "cover") return `${scaleContained(placement)},pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black:eval=frame`;
  const scale = `scale=${width}:${height}:force_original_aspect_ratio=increase:force_divisible_by=2:eval=frame`;
  return dynamicCover ? scale : `${scale},crop=${width}:${height}`;
}

function segmentFilter(
  placements: readonly VideoPlacement[],
  output: ComposeOutput,
  firstFrameHolds: ReadonlyMap<string, number> = new Map(),
  holdsBeforeTrim: ReadonlyMap<string, { readonly duration: number; readonly trim: number }> = new Map(),
  changingSizes: ReadonlySet<string> = new Set(),
): string {
  const { width, height, fps } = output;
  const chains = [`color=c=black:s=${width}x${height}:r=${fps},format=yuv420p[base0]`];
  for (const [index, placement] of placements.entries()) {
    const { x, y, width: tileWidth, height: tileHeight } = placement.rect;
    const dynamicCover = placement.fit === "cover" && changingSizes.has(placement.sourceId);
    const fit = placementFit(placement, dynamicCover);
    const cadence = videoCadence(fps, firstFrameHolds.get(placement.sourceId) ?? 0, holdsBeforeTrim.get(placement.sourceId));
    const label = dynamicCover ? `sized${index}` : `video${index}`;
    chains.push(`[${index}:v]${cadence},${fit},setsar=1,format=yuv420p[${label}]`);
    if (dynamicCover) {
      // crop caches its initial input size. Overlay evaluates the current frame
      // size instead, centering and clipping a rotating camera to a fixed tile.
      chains.push(`color=c=black:s=${tileWidth}x${tileHeight}:r=${fps},format=yuv420p[tile${index}]`);
      chains.push(`[tile${index}][sized${index}]overlay=(W-w)/2:(H-h)/2:eval=frame:eof_action=repeat[video${index}]`);
    }
    chains.push(`[base${index}][video${index}]overlay=${x}:${y}:eof_action=repeat[base${index + 1}]`);
  }
  const overlayInput = placements.length;
  // No fps filter on the UI: each image covers a whole span, and fps would hold
  // it until the next one arrives while overlay queues every base frame (>1 GB).
  // Overlay already repeats the latest UI image for each base frame.
  chains.push(`[${overlayInput}:v]format=yuva420p[ui]`);
  chains.push(`[base${placements.length}][ui]overlay=0:0:format=yuv420:eof_action=repeat[out]`);
  return chains.join(";");
}

/** Encodes the mixed audio on its own, so it can run beside the drawing. */
export function audioArgs(mixPath: string, outputPath: string, frameCount: number, output: ComposeOutput): readonly string[] {
  const filter = `asetpts=PTS-STARTPTS,aresample=48000:async=1:first_pts=0,apad,atrim=end=${seconds(frameCount / output.fps)}`;
  return [...COMMON_ARGS, "-i", mixPath, "-map", "0:a:0", "-af", filter, "-c:a", "aac", "-profile:a", "aac_low", "-b:a", "128k", "-ar", "48000", "-ac", "2", outputPath];
}

export function muxArgs(segmentListPath: string, audioPath: string, outputPath: string, output: ComposeOutput): readonly string[] {
  return [
    ...COMMON_ARGS,
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    segmentListPath,
    "-i",
    audioPath,
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    "-c",
    "copy",
    "-r",
    String(output.fps),
    // MPEG-TS concat can introduce sub-frame timestamp gaps at segment edges.
    // Restore the composed cadence without adding, dropping, or encoding frames.
    "-bsf:v",
    `setts=ts=N/(${output.fps}*TB):duration=1/(${output.fps}*TB)`,
    "-tag:v",
    "avc1",
    "-movflags",
    "+faststart",
    outputPath,
  ];
}
