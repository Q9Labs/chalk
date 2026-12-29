import assert from "node:assert/strict";
import { test } from "node:test";
import { pageRect } from "../src/compose/page-rect.js";
import { pointerPosition } from "../src/compose/plan.js";
import { createWhiteboardCamera } from "../src/compose/whiteboard-camera.js";

const AREA = { x: 8, y: 20, width: 1_000, height: 500 };
const TALL = { width: 1_000, height: 2_000 };

test("a page is whole until the presenter zooms, then shows what was in the middle of their screen", () => {
  assert.deepEqual(pageRect(TALL, AREA, undefined), { x: 383, y: 20, width: 250, height: 500 });
  const middle = pageRect(TALL, AREA, { zoom: 200, center: { x: 32_767.5, y: 32_767.5 } });
  assert.deepEqual(middle, { x: -492, y: -1_730, width: 2_000, height: 4_000 });
});

test("a zoomed page never scrolls past its edges, and starts at its top", () => {
  assert.equal(pageRect(TALL, AREA, { zoom: 200, center: { x: 0, y: 0 } }).y, AREA.y);
  assert.equal(pageRect(TALL, AREA, { zoom: 200, center: { x: 65_535, y: 65_535 } }).y, AREA.y + AREA.height - 4_000);
  assert.deepEqual(pageRect(TALL, AREA, { zoom: 200 }), { x: 8, y: 20, width: 2_000, height: 4_000 });
  assert.equal(pageRect(TALL, AREA, { zoom: 50 }).x, 258);
});

const camera = () => createWhiteboardCamera(1_000, 560);
const box = (x: number, y: number, width = 200, height = 40) => ({ x, y, width, height });

test("a board that can be read whole stays whole and still while it fills up", () => {
  const look = camera();
  const first = look({ atMs: 0, all: box(0, 0, 400, 200) });
  assert.deepEqual(look({ atMs: 1_000, all: box(0, 0, 500, 220), changed: box(400, 200, 100, 20) }), first);
});

test("a big board follows the writing, holds still while it stays in view, and moves when it leaves", () => {
  const look = camera();
  const all = box(0, 0, 6_000, 4_000);
  assert.ok(look({ atMs: 0, all }).width >= 6_000);
  const near = look({ atMs: 1_000, all, changed: box(1_000, 1_000) });
  assert.equal(near.width, 1_000);
  assert.deepEqual(look({ atMs: 2_000, all, changed: box(1_050, 1_060) }), near);
  const far = look({ atMs: 60_000, all, changed: box(5_000, 3_000) });
  assert.ok(far.x > 4_000 && far.width === 1_000);
});

test("two people writing far apart are both in view, instead of the view jumping between them", () => {
  const look = camera();
  const all = box(0, 0, 6_000, 4_000);
  look({ atMs: 0, all });
  look({ atMs: 1_000, all, changed: box(100, 100) });
  const jumped = look({ atMs: 2_000, all, changed: box(3_000, 1_500) });
  assert.ok(jumped.width === 1_000 && jumped.x > 2_000, "one jump is one person moving on");
  const both = look({ atMs: 3_000, all, changed: box(100, 160) });
  assert.ok(both.x < 100 && both.x + both.width > 3_200);
  assert.deepEqual(look({ atMs: 4_000, all, changed: box(3_000, 1_560) }), both);
});

test("a pointer is where its latest move put it, on every frame", () => {
  const moves = [0, 4, 5, 9, 20].map((frame, index) => ({ frame, x: index * 2, y: 0 }));
  const position = pointerPosition(moves, "x", 15);
  const at = (frame: number): unknown =>
    new Function("t", "lt", "pick", `return ${position.replaceAll("if(", "pick(")}`)(
      frame / 15,
      (left: number, right: number) => left < right,
      (test: boolean, yes: number, no: number) => (test ? yes : no),
    );
  assert.deepEqual([0, 3, 4, 5, 8, 9, 19, 20, 29].map(at), [0, 0, 2, 4, 4, 6, 6, 8, 8]);
});
