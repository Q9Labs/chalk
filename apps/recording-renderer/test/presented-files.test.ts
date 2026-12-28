import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { RecordingMediaSourceV1 } from "@q9labsai/recording-presentation";
import { parsePresentedFiles, type PresentedMoment } from "../src/compose/presented-files.js";
import { buildSceneSpans } from "../src/compose/scene.js";
import { EPISODE_ID, fixtureTimeline, ORIGIN_AUTHORITY_ID, PEOPLE, RECORDING_ID } from "../src/fixture/scenario.js";

const DURATION_MS = 100_000;
const SIZE = { width: 1_280, height: 720 };

const source = (participantId: string, kind: RecordingMediaSourceV1["kind"], index: number): RecordingMediaSourceV1 => ({
  sourceId: `rps_${createHash("sha256").update(`${kind}-${index}`).digest("hex")}`,
  participantId,
  participantGeneration: 1,
  kind,
  trackId: `${kind}-${index}`,
  epoch: 1,
  visible: kind !== "microphone",
});

/** Screen from 20 s to 50 s, whiteboard from 50 s to 75 s, then nothing shared. */
const asset = (id: string) => ({ id, kind: "whiteboard_state" as const, objectKey: id, contentType: "application/json", byteSize: 1, sha256: "a".repeat(64) });
const timeline = fixtureTimeline({ ...SIZE, durationMs: DURATION_MS }, { cameras: PEOPLE.map(({ id }, index) => source(id, "camera", index)), microphones: [], screen: source(PEOPLE[1].id, "screen_share", 0), screenStartMs: 20_000, screenEndMs: 50_000, whiteboardAssetIds: ["board-1", "board-2"] }, [
  asset("board-1"),
  asset("board-2"),
]);
/** What the big area shows at `second`. */
function sharedAt(second: number, presentedFiles: readonly PresentedMoment[]): string | undefined {
  const spans = buildSceneSpans({ timeline, media: { sources: [], discontinuities: [] }, speech: { speaking: [], turns: [] }, presentedFiles, cards: [], startedAtMs: 0 }, 1, SIZE);
  const tile = spans.find(({ startFrame, endFrame }) => startFrame <= second && second < endFrame)?.scene.tiles[0];
  return tile?.kind === "document" ? tile.pageAssetId : tile?.kind;
}

const page = (assetId: string, startedAtMs: number) => ({ assetId, startedAtMs });

test("each page shows from the moment it was turned to until the file goes away", () => {
  const files = [{ atMs: 76_000, page: page("one", 76_000) }, { atMs: 80_000, page: page("two", 76_000) }, { atMs: 90_000 }];
  assert.deepEqual(
    [75, 76, 79, 80, 89, 90].map((second) => sharedAt(second, files)),
    ["participant", "one", "one", "two", "two", "participant"],
  );
});

test("a file covers the whiteboard, and the whiteboard comes back after it", () => {
  const files = [{ atMs: 55_000, page: page("one", 55_000) }, { atMs: 60_000 }];
  assert.deepEqual(
    [54, 55, 60].map((second) => sharedAt(second, files)),
    ["whiteboard", "one", "whiteboard"],
  );
});

test("between a file and a screen, the one that started last is in front", () => {
  const earlier = [{ atMs: 10_000, page: page("one", 10_000) }, { atMs: 30_000, page: page("two", 10_000) }, { atMs: 60_000 }];
  assert.deepEqual(
    [19, 20, 30, 50].map((second) => sharedAt(second, earlier)),
    ["one", "screen_share", "screen_share", "two"],
    "turning a page does not cover a newer screen",
  );
  const later = [{ atMs: 30_000, page: page("one", 30_000) }, { atMs: 40_000 }];
  assert.deepEqual(
    [29, 30, 40].map((second) => sharedAt(second, later)),
    ["screen_share", "one", "screen_share"],
  );
});

test("only pages frozen with this Recording are accepted, in order", () => {
  const binding = { recordingId: RECORDING_ID, episodeId: EPISODE_ID, originAuthorityId: ORIGIN_AUTHORITY_ID, captureEpoch: 1, pageAssetIds: new Set(["one"]) };
  const parse = (moments: unknown, version = 1) => parsePresentedFiles({ version, recordingId: RECORDING_ID, episodeId: EPISODE_ID, originAuthorityId: ORIGIN_AUTHORITY_ID, captureEpoch: 1, moments }, binding);
  assert.deepEqual(
    parse([
      { atMs: 0, page: page("one", -5_000) },
      { atMs: 10, page: null },
    ]),
    [{ atMs: 0, page: page("one", -5_000) }, { atMs: 10 }],
  );
  assert.throws(() => parse([{ atMs: 0, page: page("other", 0) }]), /not frozen/);
  assert.throws(
    () =>
      parse([
        { atMs: 10, page: null },
        { atMs: 9, page: null },
      ]),
    /atMs/,
  );
  assert.throws(() => parse([], 2), /version/);
});
