import { expect, it } from "vitest";
import { leave, shownView, type AwayView } from "./document-follow";

const presenter = { page: 3, zoom: 100 };

it("follows the presenter's page and zoom as both change", () => {
  expect(shownView(presenter, null)).toEqual({ page: 3, zoom: 100, following: true });
  expect(shownView({ page: 4, zoom: 175 }, null)).toEqual({ page: 4, zoom: 175, following: true });
});

it("stays where a student turned or zoomed, while the presenter moves on", () => {
  const turned = leave(presenter, null, { page: 5 });
  expect(shownView({ page: 6, zoom: 150 }, turned)).toEqual({ page: 5, zoom: 100, following: false });
  const zoomed = leave(presenter, turned, { zoom: 200 });
  expect(shownView(presenter, zoomed)).toEqual({ page: 5, zoom: 200, following: false });
});

it("counts panning on the presenter's own page and zoom as away, until the student turns a page", () => {
  const panned = leave({ page: 3, zoom: 175 }, null, { panned: true });
  expect(shownView({ page: 3, zoom: 175 }, panned).following).toBe(false);
  expect(leave({ page: 3, zoom: 175 }, panned, { page: 4 })?.panned).toBe(false);
});

it("follows again when a student lands back exactly where the presenter is", () => {
  const away: AwayView = leave(presenter, null, { page: 4 });
  expect(leave(presenter, away, { page: 3 })).toBeNull();
  const pannedThenTurned = leave(presenter, leave(presenter, null, { panned: true }), { page: 4 });
  expect(leave(presenter, pannedThenTurned, { page: 3 })).toBeNull();
});
