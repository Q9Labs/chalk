import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { DEFAULT_GRID_OPTIONS, fitGrid, MORE_TILE_ID } from "./stage-layout";

const people = (count: number) => Array.from({ length: count }, (_, index) => `person-${index}`);

/** The same sequence on every run, so a changed layout is a change in the code. */
function randomSource(seed: number) {
  let state = seed;
  const next = () => (state = (state * 48271) % 2147483647) / 2147483647;
  return { next, between: (low: number, high: number) => Math.floor(low + next() * (high - low + 1)) };
}

it("lays out random stages exactly as it did when it tried every tile count", () => {
  const { next, between } = randomSource(7);
  const digest = createHash("sha256");
  for (let index = 0; index < 3000; index += 1) {
    const phone = next() < 0.4;
    // Whole and fractional sizes, and exact multiples of a tile plus its gap, down to a stage of nothing.
    const size = (tile: number, most: number) => (next() < 0.25 ? Math.max(0, between(0, 9) * (tile + 8) - 8) : next() < 0.5 ? between(0, most) : next() * most);
    const box = { width: size(phone ? 88 : 150, phone ? 640 : 2400), height: size(phone ? 72 : 96, 1400) };
    const ids = people(next() < 0.8 ? between(1, 40) : between(41, 140));
    const wide = next() < 0.5 ? [] : ids.filter((_, position) => next() < (position < 3 ? 0.5 : 0.05));
    const options = { ...DEFAULT_GRID_OPTIONS, minTileWidth: phone ? 88 : 150, minTileHeight: phone ? 72 : 96, maxPerPage: next() < 0.7 ? Number.POSITIVE_INFINITY : between(0, 30) };
    digest.update(JSON.stringify(fitGrid(box, ids, options, wide)));
  }
  // From the version that started at one tile per person. Only a deliberate change to the grid may change it.
  expect(digest.digest("hex")).toBe("7d0bf5411ffaf6632ff89daa0687481654af82691c125d7e5a5685c789d4da59");
});

it("shows as many people as fit and folds the rest into the last tile", () => {
  const laptop = fitGrid({ width: 1440, height: 700 }, people(300), DEFAULT_GRID_OPTIONS);
  expect(laptop.frames).toHaveLength(54);
  expect(laptop.frames.at(-1)?.id).toBe(MORE_TILE_ID);
  expect(laptop.overflowCount).toBe(247);
  expect(fitGrid({ width: 1440, height: 700 }, people(25), DEFAULT_GRID_OPTIONS)).toMatchObject({ perPage: 25, overflowCount: 0 });
  // A stage too small for one tile still shows one.
  expect(fitGrid({ width: 60, height: 40 }, people(9), DEFAULT_GRID_OPTIONS)).toMatchObject({ perPage: 1, overflowCount: 9 });
});

it("lays out a 3,000-person call without trying a count for each person", () => {
  const start = performance.now();
  fitGrid({ width: 1440, height: 700 }, people(3000), DEFAULT_GRID_OPTIONS);
  // Trying every count takes over a second; trying only counts that can fit takes well under a millisecond.
  expect(performance.now() - start).toBeLessThan(200);
});
