import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { availableParallelism } from "node:os";
import { basename, dirname, join } from "node:path";
import { annotationGeometryArgs, audioArgs, muxArgs, overlayListFor, segmentArgs, segmentListFor, type ComposeOutput, type PlannedSource } from "./compose/plan.js";
import { COMPOSE_RESULT_VERSION } from "./generated/render-contract.js";
import { createSceneArtist, type SceneArtist } from "./compose/overlay-files.js";
import { drawPointers, pointedScreen } from "./compose/pointers.js";
import { isVisualSource } from "./decoded-media.js";
import { createAnnotationTimeline, writeOnPages, type AnnotationGeometry } from "./compose/annotation-timeline.js";
import { buildSceneSpans, frameCountFor } from "./compose/scene.js";
import { copySizeFor, denseKeyframeArgs, keyframeProbeArgs, needsDenseKeyframes, type FrameSize } from "./compose/seekable-copy.js";
import { groupVideoSegments, splitVideoSegments, type VideoSegment } from "./compose/segments.js";
import { detectSpeech, readVoiceTracks } from "./compose/speech.js";
import { loadVerifiedRenderInputs, type VerifiedRenderInputs } from "./node/inputs.js";
import { isMainModule } from "./node/main-module.js";
import { readComposeRequest, validateResultPath } from "./node/request.js";

import { parseArguments } from "./node/compose-arguments.js";

export { parseArguments };

const FONTS_DIRECTORY = fileURLToPath(new URL("./fonts/", import.meta.url));

interface ComposeResultV1 {
  readonly schema_version: typeof COMPOSE_RESULT_VERSION;
  readonly recording_id: string;
  readonly episode_id: string;
  readonly presentation_sha256: string;
  readonly decoded_media_sha256: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly frame_count: number;
}

const running = new Set<ChildProcess>();

/** Sizes in the picture are written for this width. */
const DESIGN_WIDTH = 1_280;
/** Long enough that starting FFmpeg is cheap, short enough that every core stays busy until the end. */
const PIECE_SECONDS = 30;

/** Runs `work` over every item, at most one per core at a time, and keeps the results in order. */
async function mapPerCore<Item, Result>(items: readonly Item[], output: ComposeOutput, work: (item: Item, index: number) => Promise<Result>): Promise<readonly Result[]> {
  const results: Result[] = [];
  const queue = items.entries();
  const worker = async (): Promise<void> => {
    for (const [index, item] of queue) results[index] = await work(item, index);
  };
  await Promise.all(Array.from({ length: Math.min(items.length, output.threads ?? availableParallelism()) }, worker));
  return results;
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  const request = await readComposeRequest(args.requestPath);
  await Promise.all([validateResultPath(args.resultPath, request.workspaceDirectory), validateResultPath(args.outputPath, request.workspaceDirectory)]);
  const inputs = await loadVerifiedRenderInputs(request, args.annotationFile);
  const output: ComposeOutput = { width: request.width, height: request.height, fps: request.fps, encoder: args.encoder, ...(args.threads === undefined ? {} : { threads: args.threads }) };
  const workDirectory = join(inputs.workspaceDirectory, "compose");
  await mkdir(workDirectory, { mode: 0o700 });
  try {
    const speech = detectSpeech(await readVoiceTracks(inputs.media, (sourceId) => inputs.mediaFiles.get(sourceId)!.path));
    const { live, timeline, media, presentedFiles } = inputs;
    const artist = await createSceneArtist(inputs, output, FONTS_DIRECTORY);
    const scenes = buildSceneSpans({ timeline, media, speech, presentedFiles, cards: live.cards, startedAtMs: request.captureReadyAtMs }, output.fps, output);
    const spans = await artist.whiteboard.follow(writeOnPages(scenes, live.pageInk, output.fps), output.fps, output.width / DESIGN_WIDTH);
    const frameCount = frameCountFor(inputs.timeline.clock.durationMs, output.fps);
    const audioPath = join(workDirectory, "audio.m4a");
    const drawn = async (): Promise<readonly string[]> => {
      const videos = await recordedVideos(args.ffmpegPath, inputs, output);
      const reshaped = new Set(videos.filter((video) => video.copySize === undefined).map((video) => video.source.sourceId));
      const segments = splitVideoSegments(groupVideoSegments(spans), PIECE_SECONDS * output.fps, reshaped);
      const sources = await seekableSources(args.ffmpegPath, inputs, videos, segments, output, workDirectory);
      const composedSegments = await annotateSegments(args.ffmpegPath, inputs, segments, sources, output);
      return await encodeSegments(args.ffmpegPath, composedSegments, sources, inputs, artist, output, workDirectory);
    };
    const [segmentPaths] = await Promise.all([drawn(), runTool(args.ffmpegPath, audioArgs(inputs.mixPath, audioPath, frameCount, output), "ffmpeg audio")]);

    const segmentListPath = join(workDirectory, "segments.ffconcat");
    await writeFile(segmentListPath, segmentListFor(segmentPaths), { mode: 0o600 });
    await runTool(args.ffmpegPath, muxArgs(segmentListPath, audioPath, args.outputPath, output), "ffmpeg mux");

    const result: ComposeResultV1 = {
      schema_version: COMPOSE_RESULT_VERSION,
      recording_id: request.recordingId,
      episode_id: request.episodeId,
      presentation_sha256: request.presentationSha256,
      decoded_media_sha256: request.decodedMediaSha256,
      width: output.width,
      height: output.height,
      fps: output.fps,
      frame_count: frameCount,
    };
    await writeFile(args.resultPath, `${JSON.stringify(result)}\n`, { flag: "wx", mode: 0o600 });
  } finally {
    await rm(workDirectory, { recursive: true, force: true });
  }
}

interface ComposedSegment {
  readonly segment: VideoSegment;
  readonly annotated: boolean;
  /** Where the shared screen lies in the picture, once something is drawn over it. */
  readonly geometry: readonly AnnotationGeometry[];
}

async function annotateSegments(ffmpegPath: string, inputs: VerifiedRenderInputs, segments: readonly VideoSegment[], sources: ReadonlyMap<string, PlannedSource>, output: ComposeOutput): Promise<readonly ComposedSegment[]> {
  const annotation = createAnnotationTimeline(inputs.annotation, output.fps);
  const annotate = async (segment: VideoSegment): Promise<ComposedSegment> => {
    const inkedId = annotation.sourceFor(segment);
    const video = findAnnotationVideo(segment, sources, inkedId ?? pointedScreen(segment, inputs.live.pointers, output.fps));
    if (!video) return { segment, annotated: false, geometry: [] };
    const geometry = await probeAnnotationGeometry(ffmpegPath, video.source, segment, video.placement, output);
    if (inkedId === undefined) return { segment, annotated: false, geometry };
    return { segment: annotation.apply(segment, video.sourceId, video.source.startMs, geometry), annotated: true, geometry };
  };
  const composedSegments: ComposedSegment[] = [];
  for (const segment of segments) composedSegments.push(await annotate(segment));
  return composedSegments;
}

function findAnnotationVideo(segment: VideoSegment, sources: ReadonlyMap<string, PlannedSource>, sourceId: string | undefined) {
  if (sourceId === undefined) return undefined;
  const source = sources.get(sourceId);
  const placement = segment.placements.find((item) => item.sourceId === sourceId);
  return source && placement ? { source, placement, sourceId } : undefined;
}

async function encodeSegments(ffmpegPath: string, composedSegments: readonly ComposedSegment[], sources: ReadonlyMap<string, PlannedSource>, inputs: VerifiedRenderInputs, artist: SceneArtist, output: ComposeOutput, workDirectory: string): Promise<readonly string[]> {
  const overlays = await artist.paint(
    composedSegments.flatMap(({ segment }) => segment.spans),
    workDirectory,
  );
  return mapPerCore(composedSegments, output, async ({ segment, annotated, geometry }, index) => {
    const listPath = join(workDirectory, `overlays-${index}.ffconcat`);
    const segmentPath = join(workDirectory, `segment-${index}.ts`);
    // Every scene the page ink and the whiteboard camera cut must start on its own frame.
    const frameAccurate = annotated || segment.spans.some(({ scene }) => scene.tiles.some((tile) => (tile.kind === "document" && tile.ink !== undefined) || tile.kind === "whiteboard"));
    const pointers = await drawPointers(segment, geometry, { tracks: inputs.live.pointers, fps: output.fps, pageSize: artist.loadAsset }, join(workDirectory, `pointer-${index}`));
    await writeFile(
      listPath,
      overlayListFor(segment, (sceneKey) => overlays.get(sceneKey)!, output.fps, frameAccurate),
      { mode: 0o600 },
    );
    await runTool(ffmpegPath, segmentArgs(segment, sources, listPath, segmentPath, { ...output, threads: 1 }, pointers), `ffmpeg segment ${index}`);
    return segmentPath;
  });
}

type RecordedSource = VerifiedRenderInputs["media"]["sources"][number];

interface RecordedVideo {
  readonly source: RecordedSource;
  readonly path: string;
  readonly keyframes: readonly number[];
  /** The largest size it was recorded at; undefined when its shape changes, as when a phone turns. */
  readonly copySize: FrameSize | undefined;
}

async function recordedVideos(ffmpegPath: string, inputs: VerifiedRenderInputs, output: ComposeOutput): Promise<readonly RecordedVideo[]> {
  const videos = inputs.media.sources.flatMap((source) => {
    const file = inputs.mediaFiles.get(source.sourceId);
    return !isVisualSource(source) || file === undefined ? [] : [{ source, path: file.path }];
  });
  return await mapPerCore(videos, output, async ({ source, path }) => {
    const pictures = (await runTool(ffprobePathFor(ffmpegPath), keyframeProbeArgs(path), "ffprobe"))
      .split("\n")
      .map((line) => line.split(",").map(Number.parseFloat))
      .filter(([time]) => Number.isFinite(time));
    return { source, path, keyframes: pictures.map(([time]) => time!), copySize: copySizeFor(pictures.map(([, width, height]) => ({ width: width!, height: height! }))) };
  });
}

/**
 * Video sources as recorded, except tracks whose sparse keyframes would make
 * the segments' seeks decode more than a one-off re-encode costs.
 */
async function seekableSources(ffmpegPath: string, inputs: VerifiedRenderInputs, videos: readonly RecordedVideo[], segments: readonly VideoSegment[], output: ComposeOutput, workDirectory: string): Promise<ReadonlyMap<string, PlannedSource>> {
  const prepared = await mapPerCore(videos, output, async (video, index) => [video.source.sourceId, await prepareSeekableSource(ffmpegPath, inputs.media, video, segments, output, join(workDirectory, `dense-${index}.mkv`))] as const);
  return new Map(prepared);
}

async function prepareSeekableSource(ffmpegPath: string, media: VerifiedRenderInputs["media"], video: RecordedVideo, segments: readonly VideoSegment[], output: ComposeOutput, densePath: string): Promise<PlannedSource> {
  const { source, path, keyframes, copySize } = video;
  const { startMs } = source;
  const uses = placementsOf(source, segments, output.fps);
  if (uses.length === 0) return { path, startMs, changingSize: false };
  const starts = uses.map((use) => use.start);
  const frozen = frozenDecode(media, source, starts);
  // One fixed size cannot hold a picture whose shape changes, so those frames are composed directly.
  if (copySize === undefined) return { path, startMs, changingSize: true, ...frozen };
  if (!(frozen ?? needsDenseKeyframes(keyframes, starts, (source.endMs - startMs) / 1_000))) return { path, startMs, changingSize: false };
  const shown = uses.map((use) => use.placement);
  await runTool(ffmpegPath, denseKeyframeArgs(path, densePath, { ...output, threads: 1 }, copySize, shown, frozen?.decodeFromStartSeconds), `ffmpeg dense keyframes ${source.sourceId}`);
  return { path: densePath, startMs, changingSize: false };
}

/** Where the picture shows this source, and how far into the source each place starts. */
function placementsOf({ sourceId, startMs }: RecordedVideo["source"], segments: readonly VideoSegment[], fps: number) {
  return segments.flatMap(({ startFrame, placements }) => placements.filter((placement) => placement.sourceId === sourceId).map((placement) => ({ placement, start: Math.max(0, startFrame / fps - startMs / 1_000) })));
}

/** A seek into a gap finds no picture, so a source with one there is decoded from its start. */
function frozenDecode(media: VerifiedRenderInputs["media"], source: VerifiedRenderInputs["media"]["sources"][number], starts: readonly number[]): { readonly decodeFromStartSeconds: number } | undefined {
  return hasFrozenSeek(media, source, starts) ? { decodeFromStartSeconds: (source.endMs - source.startMs) / 1_000 } : undefined;
}

function hasFrozenSeek(media: VerifiedRenderInputs["media"], source: VerifiedRenderInputs["media"]["sources"][number], starts: readonly number[]): boolean {
  return media.discontinuities.some((gap) => gap.sourceId === source.sourceId && (gap.endMs >= source.endMs || starts.some((start) => start * 1_000 + source.startMs >= gap.startMs && start * 1_000 + source.startMs < gap.endMs)));
}

function ffprobePathFor(ffmpegPath: string): string {
  return basename(ffmpegPath) === ffmpegPath ? "ffprobe" : join(dirname(ffmpegPath), "ffprobe");
}

async function probeAnnotationGeometry(ffmpegPath: string, source: PlannedSource, segment: VideoSegment, placement: VideoSegment["placements"][number], output: ComposeOutput): Promise<readonly AnnotationGeometry[]> {
  const result: AnnotationGeometry[] = [];
  let previousSize = "";
  await runTool(ffmpegPath, annotationGeometryArgs(source, segment, placement, output), "recording annotation geometry", (line) => {
    const match = /Parsed_showinfo_.* n:\s*(\d+).* s:(\d+)x(\d+) /.exec(line);
    if (match === null) return;
    const [, number, rawWidth, rawHeight] = match;
    const size = `${rawWidth}x${rawHeight}`;
    if (previousSize === size) return;
    previousSize = size;
    const width = Number(rawWidth);
    const height = Number(rawHeight);
    // FFmpeg pads the 4:2:0 screen on an even chroma boundary.
    const x = placement.rect.x + Math.floor((placement.rect.width - width) / 4) * 2;
    const y = placement.rect.y + Math.floor((placement.rect.height - height) / 4) * 2;
    result.push({ frame: segment.startFrame + Number(number), content: { x, y, width, height } });
  });
  if (result[0]?.frame !== segment.startFrame) throw new TypeError("recording annotation has no decoded screen geometry");
  return result;
}

async function runTool(path: string, args: readonly string[], label: string, onStderrLine?: (line: string) => void): Promise<string> {
  const child = spawn(path, args, { stdio: ["ignore", "pipe", "pipe"] });
  running.add(child);
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    if (stderr.length < 16_384) stderr += chunk;
  });
  if (onStderrLine !== undefined) createInterface({ input: child.stderr }).on("line", onStderrLine);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    if (code !== 0) throw new Error(`${label} exited with ${code}: ${stderr.trim()}`);
    return stdout;
  } finally {
    running.delete(child);
  }
}

// The worker stops this process with SIGTERM; FFmpeg children must not outlive it.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    for (const child of running) child.kill("SIGKILL");
    process.exit(128 + (signal === "SIGTERM" ? 15 : 2));
  });
}

if (isMainModule(import.meta.url)) {
  await main().catch((error: unknown) => {
    for (const child of running) child.kill("SIGKILL");
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 1;
  });
}
