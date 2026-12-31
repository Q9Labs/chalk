import { expect, it } from "vitest";
import { boardDocument, leavePresenter, pageMiddle, scrollToMiddle, shownPlace, type AwayPlace } from "./place";

const PAGE_UNITS = 65_535;
const presenter = { page: 3, zoom: 100 };
const wide = { room: 700, content: 2_400, pageStart: 72, pageLength: 2_300 };
const tall = { room: 1_100, content: 2_400, pageStart: 72, pageLength: 2_300 };

it("follows the presenter's page and zoom as both change", () => {
  expect(shownPlace(presenter, null)).toEqual({ page: 3, zoom: 100, following: true });
  expect(shownPlace({ page: 4, zoom: 175 }, null)).toEqual({ page: 4, zoom: 175, following: true });
});

it("stays where a student turned or zoomed, while the presenter moves on", () => {
  const turned = leavePresenter(presenter, null, { page: 5 });
  expect(shownPlace({ page: 6, zoom: 150 }, turned)).toEqual({ page: 5, zoom: 100, following: false });
  const zoomed = leavePresenter(presenter, turned, { zoom: 200 });
  expect(shownPlace(presenter, zoomed)).toEqual({ page: 5, zoom: 200, following: false });
});

it("counts panning on the presenter's own page and zoom as away, until the student turns a page", () => {
  const panned = leavePresenter({ page: 3, zoom: 175 }, null, { panned: true });
  expect(shownPlace({ page: 3, zoom: 175 }, panned).following).toBe(false);
  expect(leavePresenter({ page: 3, zoom: 175 }, panned, { page: 4 })?.panned).toBe(false);
});

it("follows again when a student lands back exactly where the presenter is", () => {
  const away: AwayPlace = leavePresenter(presenter, null, { page: 4 });
  expect(leavePresenter(presenter, away, { page: 3 })).toBeNull();
  const pannedThenTurned = leavePresenter(presenter, leavePresenter(presenter, null, { panned: true }), { page: 4 });
  expect(leavePresenter(presenter, pannedThenTurned, { page: 3 })).toBeNull();
});

it("shows the file put on the Board last", () => {
  expect(boardDocument([])).toBeUndefined();
  expect(
    boardDocument([
      { id: "new", startedAtMs: 20 },
      { id: "old", startedAtMs: 10 },
    ]),
  ).toEqual({ id: "new", startedAtMs: 20 });
});

it("puts the same page point in the middle of a screen with another shape", () => {
  const middle = pageMiddle({ ...wide, scroll: 800 });
  const other = scrollToMiddle(tall, middle);
  expect(other + tall.room / 2).toBeCloseTo(800 + wide.room / 2, 0);
  expect(scrollToMiddle(wide, middle)).toBeCloseTo(800, 0);
});

it("keeps the edges of the page at the edges of every screen", () => {
  expect(pageMiddle({ ...wide, scroll: 0 })).toBe(0);
  expect(scrollToMiddle(tall, 0)).toBe(0);
  expect(pageMiddle({ ...wide, scroll: 1_700 })).toBe(PAGE_UNITS);
  expect(scrollToMiddle(tall, PAGE_UNITS)).toBe(1_300);
});

it("names the middle of a page that fits, and never scrolls it", () => {
  const fits = { room: 700, content: 700, pageStart: 0, pageLength: 600 };
  expect(pageMiddle({ ...fits, scroll: 0 })).toBe(32_768);
  expect(scrollToMiddle(fits, 32_768)).toBe(0);
});
