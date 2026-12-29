import assert from "node:assert/strict";
import { test } from "node:test";
import { writeOnPages } from "../src/compose/annotation-timeline.js";
import { createCardSchedule } from "../src/compose/cards.js";
import { parseLiveMoments } from "../src/compose/live-moments.js";
import type { SceneSpan } from "../src/compose/scene.js";
import { FIXTURE_STARTED_AT_MS, liveMoments } from "../src/fixture/live-moments.js";
import { EPISODE_ID, ORIGIN_AUTHORITY_ID, RECORDING_ID } from "../src/fixture/scenario.js";

const binding = { recordingId: RECORDING_ID, episodeId: EPISODE_ID, originAuthorityId: ORIGIN_AUTHORITY_ID, captureEpoch: 1, startedAtMs: FIXTURE_STARTED_AT_MS };
const DURATION_MS = 100_000;
const fixture = () => JSON.parse(liveMoments(DURATION_MS, "page").toString()) as { moments: unknown[] };

function parse(moments: readonly unknown[]) {
  const skipped: string[] = [];
  return { live: parseLiveMoments({ ...fixture(), moments }, binding, (reason) => skipped.push(reason)), skipped };
}

const card = (atMs: number, state: string, blocks: readonly object[] = []) => ({ atMs, kind: "card", cardId: "card", senderId: "agent", card: { state, title: "Quick check", blocks, actions: [] } });
const mark = (atMs: number, index: number) => (fixture().moments as { kind: string }[]).filter(({ kind }) => kind === "page_change").map((moment) => ({ ...moment, atMs }))[index]!;

test("what a newer Chalk saved, or saved wrongly, is left out and the rest is kept", () => {
  const { live, skipped } = parse([{ atMs: 0, kind: "from_the_future" }, { atMs: 1, kind: "card", cardId: "bad", senderId: "agent", card: { state: "open", blocks: [{ type: "timer", ends_at: "soon" }] } }, card(2, "open")]);
  assert.equal(skipped.length, 2);
  assert.equal(live.cards.length, 1);
});

test("a Recording's moments cannot be read for another one", () => {
  assert.throws(() => parseLiveMoments(fixture(), { ...binding, recordingId: "another" }, () => {}), /mismatched recordingId/);
});

test("a card counts down, says it closed, then leaves", () => {
  const endsAt = new Date(FIXTURE_STARTED_AT_MS + 12_000).toISOString();
  const { live } = parse([card(10_000, "open", [{ type: "timer", ends_at: endsAt, label: "Left" }]), card(12_000, "closed")]);
  const schedule = createCardSchedule(live.cards, DURATION_MS);
  assert.ok([10_000, 11_000, 12_000, 14_000].every((time) => schedule.changeTimes.includes(time)));
  const seen = [9_999, 10_000, 11_000, 12_000, 13_999, 14_000].map((time) => schedule.at(time)).map((shown) => shown && [shown.closed, ...shown.blocks.map((block) => block.type === "timer" && block.text)]);
  assert.deepEqual(seen, [undefined, [false, "Left 0:02"], [false, "Left 0:01"], [true], [true], undefined]);
});

test("a capture that starts over drops the cards and ink that were gone by then", () => {
  const { live } = parse([{ atMs: 0, kind: "checkpoint" }, card(1_000, "open"), mark(1_000, 0), { atMs: 5_000, kind: "checkpoint" }]);
  const schedule = createCardSchedule(live.cards, DURATION_MS);
  assert.ok(schedule.at(4_999));
  assert.equal(schedule.at(5_000), undefined);
  assert.equal(live.pageInk.get("page")?.[0]?.closedAtMs, 5_000);
});

test("ink appears on its page as it is written and is still there when the page comes back", () => {
  const { live } = parse([mark(2_000, 0), mark(8_000, 1)]);
  const span = (startFrame: number, endFrame: number, pageAssetId: string) => ({ startFrame, endFrame, sceneKey: pageAssetId, scene: { tiles: [{ kind: "document", pageAssetId }] } }) as unknown as SceneSpan;
  const spans = writeOnPages([span(0, 5, "page"), span(5, 10, "other"), span(10, 15, "page")], live.pageInk, 1);
  const ink = spans.map(({ startFrame, scene }) => [startFrame, scene.tiles[0]?.kind === "document" ? (scene.tiles[0].ink?.marks.length ?? 0) : undefined]);
  assert.deepEqual(ink, [
    [0, 0],
    [2, 1],
    [5, 0],
    [10, 2],
  ]);
});
