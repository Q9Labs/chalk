import { describe, expect, it } from "vitest";
import { BOARD_PAGE_CAP, BOARD_PAGE_WIDTH, clampPageRange, pagePenColor, pageSlots, placesWhole } from "./board-page-plan";

describe("board file pages", () => {
  it("places a short file whole and asks which pages of a long one", () => {
    expect(placesWhole(1)).toBe(true);
    expect(placesWhole(BOARD_PAGE_CAP)).toBe(true);
    expect(placesWhole(BOARD_PAGE_CAP + 1)).toBe(false);
  });

  it("keeps a picked range inside the file and the cap", () => {
    expect(clampPageRange(120, 1, 120)).toEqual({ from: 1, to: BOARD_PAGE_CAP });
    expect(clampPageRange(120, 50, 55)).toEqual({ from: 50, to: 55 });
    expect(clampPageRange(120, 118, 200)).toEqual({ from: 118, to: 120 });
    expect(clampPageRange(120, 0, -4)).toEqual({ from: 1, to: 1 });
    expect(clampPageRange(120, Number.NaN, Number.NaN)).toEqual({ from: 1, to: 1 });
    expect(clampPageRange(120, 30, 20)).toEqual({ from: 30, to: 30 });
  });

  it("stacks pages in one column at the board's page width, keeping each page's shape", () => {
    const slots = pageSlots(
      [],
      [
        { page: 1, width: 1236, height: 1600 },
        { page: 2, width: 1600, height: 900 },
      ],
    );
    expect(slots).toEqual([
      { page: 1, x: 0, y: 0, width: BOARD_PAGE_WIDTH, height: 1036 },
      { page: 2, x: 0, y: 1036 + 48, width: BOARD_PAGE_WIDTH, height: 450 },
    ]);
  });

  it("puts pages to the right of what is already drawn, so no one's ink is covered", () => {
    const [slot] = pageSlots(
      [
        { x: -200, y: 40, width: 300, height: 100 },
        { x: 400, y: -60, width: 100, height: 20 },
      ],
      [{ page: 3, width: 800, height: 800 }],
    );
    expect(slot).toMatchObject({ x: 620, y: -60, width: BOARD_PAGE_WIDTH, height: BOARD_PAGE_WIDTH });
  });

  it("places pages beside a rotated drawing's visible edge, not its unrotated box", () => {
    // A 100 by 600 rectangle at the origin turned a quarter turn reaches x = 350 and starts at y = 250.
    const [slot] = pageSlots([{ x: 0, y: 0, width: 100, height: 600, angle: Math.PI / 2 }], [{ page: 1, width: 800, height: 1000 }]);
    expect(slot?.x).toBeCloseTo(350 + 120);
    expect(slot?.y).toBeCloseTo(250);
  });

  it("hands a light-ink pen red on white pages, and leaves a picked colour alone", () => {
    expect(pagePenColor("ink", "chalkboard", "light")).toBe("red");
    expect(pagePenColor("ink", "dots", "dark")).toBe("red");
    expect(pagePenColor("ink", "dots", "light")).toBe("ink");
    expect(pagePenColor("ink", "paper", "dark")).toBe("ink");
    expect(pagePenColor("blue", "chalkboard", "dark")).toBe("blue");
  });
});
