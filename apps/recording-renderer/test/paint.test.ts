import assert from "node:assert/strict";
import test from "node:test";
import { createPaintKit, wrapText } from "../src/compose/draw.js";
import { paintCard } from "../src/compose/paint-card.js";
import { paintMessages } from "../src/compose/paint-messages.js";
import type { SceneCardTile, SceneTile } from "../src/compose/scene.js";

const kit = () => createPaintKit({ width: 1_280, height: 720, fontFamilies: "sans-serif", faceFontFamilies: "monospace", loadAsset: () => Promise.reject(new Error("no pictures here")), drawWhiteboard: () => Promise.reject(new Error("no board here")) });

/** The lowest and highest row with something drawn in it. */
function drawnRows({ context, width, height }: ReturnType<typeof kit>): { readonly top: number; readonly bottom: number } | undefined {
  const { data } = context.getImageData(0, 0, width, height);
  const rows = Array.from({ length: height }, (_, y) => y).filter((y) => data.subarray(y * width * 4, (y + 1) * width * 4).some((value) => value !== 0));
  return rows.length === 0 ? undefined : { top: rows[0]!, bottom: rows.at(-1)! };
}

test("text wraps inside its width, keeps its own lines, breaks a long link and ends in an ellipsis", () => {
  const { context } = kit();
  context.font = "400 18px sans-serif";
  const fits = (lines: readonly string[], width: number) =>
    assert.ok(
      lines.every((line) => context.measureText(line).width <= width + 1),
      JSON.stringify(lines),
    );

  assert.deepEqual(wrapText(context, "one\ntwo", 400, 3), ["one", "two"]);
  const wrapped = wrapText(context, "please open your books on page twelve and read it", 160, 10);
  fits(wrapped, 160);
  assert.equal(wrapped.join(" "), "please open your books on page twelve and read it");
  const link = wrapText(context, `see ${"https://example.com/".repeat(4)}`, 160, 10);
  fits(link, 160);
  assert.equal(link.join(""), `see${"https://example.com/".repeat(4)}`);
  const cut = wrapText(context, "word ".repeat(60), 160, 3);
  assert.equal(cut.length, 3);
  assert.ok(cut.at(-1)!.endsWith("…"));
  fits(cut, 160);
});

test("chat messages stack upwards from the corner of the big area, clear of a person's name", () => {
  const rect = { x: 0, y: 0, width: 900, height: 700 };
  const board: SceneTile = { kind: "whiteboard", rect, stateAssetId: "board", revision: 1 };
  const person: SceneTile = { kind: "participant", rect, participant: { id: "a", displayName: "Nora", handRaised: false, speaking: false }, prominent: true };
  const message = { name: "Sam", text: "I think it is five", leaving: false };

  const one = kit();
  const above = paintMessages(one, [message], board);
  const rows = drawnRows(one)!;
  assert.ok(rows.bottom < 700 - 15 && rows.top >= above);
  assert.ok(paintMessages(kit(), [message, message], board) < above);
  assert.equal(paintMessages(kit(), [message], person), above - 56);
  assert.equal(drawnRows(((empty) => (paintMessages(empty, [], board), empty))(kit())), undefined);
});

test("a card shows every kind of block and stays inside its place", () => {
  const blocks: SceneCardTile["blocks"] = [
    { type: "text", text: "Which is a prime number?", tone: "heading" },
    { type: "list", numbered: true, items: ["Read", "Answer"] },
    { type: "code", code: "x = 5" },
    { type: "timer", text: "0:42 left" },
    { type: "image", alt: "A number line" },
    { type: "choices", label: "Pick one", options: ["7", "9"] },
    { type: "short_text", label: "Why?", placeholder: "Your answer" },
    { type: "rating", label: "How sure are you?", scale: 5, lowLabel: "Not at all", highLabel: "Very" },
  ];
  const card = { senderId: "agent", senderName: "Tutor", closed: false, title: "Quick quiz", actions: [{ label: "Send", primary: true }], rect: { x: 900, y: 40, width: 340, height: 640 } } as Omit<SceneCardTile, "blocks">;
  const heights = blocks.map((_, index) => {
    const paper = kit();
    paintCard(paper, { ...card, blocks: blocks.slice(0, index + 1) });
    const { top, bottom } = drawnRows(paper)!;
    assert.ok(top >= 39 && bottom <= 681, `${index + 1} blocks reach from ${top} to ${bottom}`);
    return bottom - top;
  });
  assert.ok(
    heights.every((height, index) => index === 0 || height > heights[index - 1]!),
    `each block makes the card taller: ${heights.join(", ")}`,
  );
});
