import { expect, it } from "vitest";
import { FIT, movePage, pageFrame, pagePart, toggleZoom } from "./page-geometry";

const letter = { width: 1_236, height: 1_600 };
/** An upright phone: the page is as wide as the tile. */
const phone = { width: 374, height: 600, top: 0, bottom: 60 };
/** An iPad on its side: the page is as high as the tile. */
const pad = { width: 800, height: 700, top: 52, bottom: 62 };
const whole = { zoom: FIT, view: null };

it("shows the whole page clear of the controls", () => {
  const upright = pageFrame(phone, letter, whole);
  expect(upright.width).toBe(374);
  expect(upright.y + upright.height).toBeLessThanOrEqual(phone.height - phone.bottom);
  const wide = pageFrame(pad, letter, whole);
  expect(wide.y).toBeCloseTo(52);
  expect(wide.height).toBeCloseTo(586);
  expect(wide.x + wide.width / 2).toBeCloseTo(400);
});

it("puts the presenter's place in the middle of screens of another shape", () => {
  const view = { x: 32_768, y: 40_000 };
  for (const box of [phone, pad]) {
    const frame = pageFrame(box, letter, { zoom: 200, view });
    expect(frame.width).toBe(box.width * 2);
    expect((box.height / 2 - frame.y) / frame.height).toBeCloseTo(40_000 / 65_535, 3);
  }
});

it("starts a zoomed page at its top left, and lets its end clear the controls", () => {
  expect(pageFrame(pad, letter, { zoom: 200, view: null })).toMatchObject({ x: 0, y: 52 });
  const end = pageFrame(pad, letter, { zoom: 200, view: { x: 65_535, y: 65_535 } });
  expect(end.x + end.width).toBeCloseTo(pad.width);
  expect(end.y + end.height).toBeCloseTo(pad.height - pad.bottom);
});

it("keeps the point under the fingers there while they pinch and move", () => {
  const before = pageFrame(pad, letter, { zoom: 150, view: { x: 30_000, y: 30_000 } });
  const from = { x: 300, y: 350 };
  const to = { x: 320, y: 330 };
  const after = movePage(pad, letter, before, { scale: 1.5, from, to });
  expect((to.x - after.x) / after.width).toBeCloseTo((from.x - before.x) / before.width);
  expect((to.y - after.y) / after.height).toBeCloseTo((from.y - before.y) / before.height);
});

it("keeps the page in the box, between the whole page and four times the width", () => {
  const fit = pageFrame(phone, letter, whole);
  const still = { x: 100, y: 100 };
  expect(movePage(phone, letter, fit, { scale: 0.3, from: still, to: still })).toEqual(fit);
  expect(movePage(phone, letter, fit, { scale: 1, from: still, to: { x: 300, y: 400 } })).toEqual(fit);
  const large = movePage(phone, letter, fit, { scale: 50, from: still, to: { x: 5_000, y: 5_000 } });
  expect(large).toMatchObject({ x: 0, y: 0, width: 1_496 });
});

it("reads back the part a gesture left, and calls almost the whole page the whole page", () => {
  const frame = movePage(pad, letter, pageFrame(pad, letter, whole), { scale: 3, from: { x: 400, y: 300 }, to: { x: 380, y: 260 } });
  const again = pageFrame(pad, letter, pagePart(pad, letter, frame));
  expect(again.x).toBeCloseTo(frame.x, 0);
  expect(again.y).toBeCloseTo(frame.y, 0);
  const almost = movePage(pad, letter, pageFrame(pad, letter, whole), { scale: 1.02, from: { x: 400, y: 300 }, to: { x: 400, y: 300 } });
  expect(pagePart(pad, letter, almost)).toEqual(whole);
});

it("zooms in where a double tap lands, and back out", () => {
  const at = { x: 250, y: 400 };
  const fit = pageFrame(phone, letter, whole);
  const near = toggleZoom(phone, letter, whole, at);
  const frame = pageFrame(phone, letter, near);
  expect(frame.width).toBeCloseTo(fit.width * 2);
  expect((at.x - frame.x) / frame.width).toBeCloseTo((at.x - fit.x) / fit.width, 2);
  expect(toggleZoom(phone, letter, near, at)).toEqual(whole);
});
