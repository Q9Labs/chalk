import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PointerTrack } from "../src/compose/live-moments.js";
import { drawPointers } from "../src/compose/pointers.js";
import type { SceneTile } from "../src/compose/scene.js";

const FPS = 10;
const page: SceneTile = { kind: "document", rect: { x: 100, y: 0, width: 1_000, height: 700 }, pageAssetId: "page-1" };
const scene = { tiles: [page], reactions: [], messages: [] };
const segment = { startFrame: 20, endFrame: 50, spans: [{ startFrame: 20, endFrame: 50, sceneKey: "page", scene }], placements: [] };

function laser(samples: PointerTrack["samples"]): PointerTrack {
  return { participantId: "teacher", name: "Nora", color: "#1f7ad6", surface: { kind: "page", pageAssetId: "page-1" }, samples };
}

async function draw(track: PointerTrack, tile: SceneTile = page) {
  const directory = await mkdtemp(join(tmpdir(), "pointers-"));
  try {
    const shown = { ...segment, spans: [{ ...segment.spans[0]!, scene: { ...scene, tiles: [tile] } }] };
    return await drawPointers(shown, [], { tracks: [track], fps: FPS, pageSize: async () => ({ width: 1_000, height: 700 }) }, join(directory, "pointer"));
  } finally {
    await rm(directory, { recursive: true });
  }
}

test("a laser on a page starts when the teacher points and moves only when it must", async () => {
  const [overlay, ...others] = await draw(
    laser([
      { atMs: 3_000, x: 32_768, y: 32_768 },
      { atMs: 3_100, x: 33_000, y: 32_768 },
      { atMs: 3_300, x: 58_982, y: 32_768 },
    ]),
  );
  assert.equal(others.length, 0);
  // The picture around the pointer is 512 × 288 with the pointer in its middle, and stays put for a small move.
  assert.deepEqual(overlay?.moves, [
    { frame: 10, x: 600 - 256, y: 350 - 144 },
    { frame: 13, x: 1_000 - 256, y: 350 - 144 },
  ]);
});

test("a pointer outside the visible part of a zoomed page is not drawn", async () => {
  const samples = [{ atMs: 3_000, x: 32_768, y: 65_000 }];
  assert.equal((await draw(laser(samples), { ...page, view: { zoom: 200 } })).length, 0);
  assert.equal((await draw(laser(samples), { ...page, view: { zoom: 200, center: { x: 32_768, y: 65_535 } } })).length, 1);
});

test("a pointer waits while only the class's name is on screen", async () => {
  const opening = { ...segment, spans: [{ startFrame: 20, endFrame: 50, sceneKey: "title", scene: { tiles: [], reactions: [], messages: [], title: { name: "Algebra", faces: [] } } }] };
  assert.deepEqual(await drawPointers(opening, [], { tracks: [laser([{ atMs: 3_000, x: 0, y: 0 }])], fps: FPS, pageSize: async () => ({ width: 1, height: 1 }) }, "/nowhere/pointer"), []);
});
