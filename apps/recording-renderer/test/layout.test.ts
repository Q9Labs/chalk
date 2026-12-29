import assert from "node:assert/strict";
import { test } from "node:test";
import { recordingLayout } from "../src/compose/layout.js";
import type { SceneSpan } from "../src/compose/scene.js";
import { groupVideoSegments, splitVideoSegments } from "../src/compose/segments.js";

const people = (count: number, camera: boolean) => Array.from({ length: count }, (_, index) => ({ id: `person-${index}`, camera }));

for (const count of [1, 3, 5, 12, 40]) {
  for (const camera of [true, false]) {
    test(`${count} people ${camera ? "with" : "without"} cameras fit beside the big area, and everyone is seated or counted`, () => {
      const { main, column, more } = recordingLayout(1_280, 720, people(count, camera), true);
      assert.equal(column.length + (more?.count ?? 0), count);
      const rects = [...column.map(({ rect }) => rect), ...(more === undefined ? [] : [more.rect])];
      for (const [index, rect] of rects.entries()) {
        assert.ok(rect.x >= main.x + main.width && rect.x + rect.width <= 1_280, "the column stays clear of the big area");
        assert.ok(rect.y >= main.y - 0.01 && rect.y + rect.height <= main.y + main.height + 0.01, "the column is no taller than the big area");
        const next = rects[index + 1];
        assert.ok(next === undefined || rect.y + rect.height < next.y, "tiles do not overlap");
      }
    });
  }
}

test("shared content keeps 16:9 and leaves a strip for captions", () => {
  const { main } = recordingLayout(1_280, 720, people(3, true), true);
  assert.equal(main.width / main.height, 16 / 9);
  assert.ok(720 - main.y - main.height > 100);
});

test("one person alone fills the picture", () => {
  assert.deepEqual(recordingLayout(1_280, 720, [], false), { main: { x: 8, y: 8, width: 1_264, height: 704 }, column: [] });
});

test("a segment splits into pieces that cover the same frames, unless its camera is slow to reach", () => {
  const tile = { kind: "participant", rect: { x: 0, y: 0, width: 10, height: 10 }, video: { sourceId: "camera", fit: "cover" } };
  const span = (startFrame: number, endFrame: number, tiles: readonly unknown[]) => ({ startFrame, endFrame, scene: { tiles } }) as unknown as SceneSpan;
  const segments = groupVideoSegments([span(0, 50, [tile]), span(50, 100, [tile]), span(100, 120, [])]);
  const frames = (list: typeof segments) => list.map(({ startFrame, endFrame }) => [startFrame, endFrame]);
  assert.deepEqual(frames(segments), [
    [0, 100],
    [100, 120],
  ]);
  assert.deepEqual(frames(splitVideoSegments(segments, 40, new Set())), [
    [0, 40],
    [40, 80],
    [80, 100],
    [100, 120],
  ]);
  assert.deepEqual(frames(splitVideoSegments(segments, 40, new Set(["camera"]))), frames(segments));
});

for (const count of [0, 1, 2, 3, 12]) {
  test(`a card leaves room for ${count} people, seated or counted, and nothing overlaps`, () => {
    const { main, column, more, card } = recordingLayout(1_280, 720, people(count, true), true, true);
    assert.equal(column.length + (more?.count ?? 0), count);
    assert.ok(card !== undefined && card.height > 300 && card.x === main.x + main.width + 8 && card.y + card.height === main.y + main.height);
    const rects = [...column.map(({ rect }) => rect), ...(more === undefined ? [] : [more.rect]), card];
    for (const [index, left] of rects.entries()) for (const right of rects.slice(index + 1)) assert.ok(left.x + left.width < right.x || left.y + left.height < right.y || right.x + right.width < left.x, "tiles do not overlap");
  });
}
