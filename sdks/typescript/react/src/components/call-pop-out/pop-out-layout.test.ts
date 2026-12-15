import { describe, expect, it } from "vitest";
import { LOW_TIER_MAX_SEATS, MAX_SEATS, SEAT_GUTTER, seatLayout, shareLayout, type SeatRect } from "./pop-out-layout";

const layout = (width: number, height: number, people: number, maxSeats = MAX_SEATS, previousSeats?: number) => seatLayout({ width, height, people, maxSeats, previousSeats });
const box = ({ x, y, width, height }: SeatRect) => [x, y, width, height];

describe("seatLayout", () => {
  it("gives one other person the whole window", () => {
    expect(layout(400, 264, 1).map(box)).toEqual([[0, 0, 400, 264]]);
    expect(layout(400, 264, 0)).toEqual([]);
  });

  it("puts two people side by side in a wide or square window and stacks them in a tall one", () => {
    expect(layout(400, 264, 2).map(box)).toEqual([
      [0, 0, 198, 264],
      [202, 0, 198, 264],
    ]);
    expect(layout(320, 320, 2).map(box)).toEqual([
      [0, 0, 158, 320],
      [162, 0, 158, 320],
    ]);
    expect(layout(240, 400, 2).map(box)).toEqual([
      [0, 0, 240, 198],
      [0, 202, 240, 198],
    ]);
  });

  it("seats three people as two over one in a wide window, every tile the same size and the last centred", () => {
    expect(layout(400, 264, 3).map(box)).toEqual([
      [0, 0, 198, 130],
      [202, 0, 198, 130],
      [101, 134, 198, 130],
    ]);
  });

  it("stacks three people in a tall window", () => {
    expect(layout(240, 400, 3).map(box)).toEqual([
      [0, 0, 240, 130],
      [0, 134, 240, 130],
      [0, 268, 240, 130],
    ]);
  });

  it("seats four people in a 2×2 grid, and stacks them only when a tall window has room", () => {
    expect(layout(400, 264, 4).map(box)).toEqual([
      [0, 0, 198, 130],
      [202, 0, 198, 130],
      [0, 134, 198, 130],
      [202, 134, 198, 130],
    ]);
    expect(layout(240, 480, 4).map((rect) => rect.height)).toEqual([117, 117, 117, 117]);
    // 240×400 cannot stack four at the minimum height, and a 2×2 grid is too narrow, so it shows three and lists one.
    expect(layout(240, 400, 4)).toHaveLength(3);
  });

  it("shows at most four seats, and two on a low-tier device", () => {
    expect(layout(640, 420, 7)).toHaveLength(4);
    expect(layout(640, 420, 7, LOW_TIER_MAX_SEATS)).toHaveLength(2);
    expect(layout(640, 420, 1, LOW_TIER_MAX_SEATS)).toHaveLength(1);
  });

  it("drops seats as the window shrinks below the minimum tile, down to one", () => {
    expect(layout(300, 200, 3)).toHaveLength(2);
    expect(layout(240, 160, 5)).toHaveLength(1);
    expect(layout(240, 160, 5)[0]).toEqual({ x: 0, y: 0, width: 240, height: 160 });
  });

  it("leaves a gutter between tiles and none around the edge", () => {
    const [left, right] = layout(400, 264, 2);
    expect((right?.x ?? 0) - ((left?.x ?? 0) + (left?.width ?? 0))).toBe(SEAT_GUTTER);
    expect(left?.x).toBe(0);
  });

  it("only gains a seat 12px past the minimum, so a slow resize does not flicker between counts", () => {
    // Two rows of 104 need 212px; growing from two seats to three needs two rows of 116, so 236px.
    expect(layout(320, 214, 3, MAX_SEATS, 2)).toHaveLength(2);
    expect(layout(320, 214, 3)).toHaveLength(3);
    expect(layout(320, 214, 3, MAX_SEATS, 3)).toHaveLength(3);
    expect(layout(320, 235, 3, MAX_SEATS, 2)).toHaveLength(2);
    expect(layout(320, 236, 3, MAX_SEATS, 2)).toHaveLength(3);
    expect(layout(320, 210, 3, MAX_SEATS, 3)).toHaveLength(2);
  });
});

describe("shareLayout", () => {
  const wide = 16 / 9;

  it("puts a name bar for the speaker in the strip a 16:9 screen leaves in the default window", () => {
    expect(shareLayout(400, 264, wide)).toEqual({ screen: { x: 0, y: 0, width: 400, height: 225 }, speaker: "bar", strip: { x: 0, y: 225, width: 400, height: 39 } });
  });

  it("draws a live speaker thumbnail when the strip is at least 56px", () => {
    expect(shareLayout(640, 420, wide)).toMatchObject({ speaker: "thumbnail", strip: { y: 360, height: 60 } });
  });

  it("stacks the screen over a real speaker tile in a tall window", () => {
    expect(shareLayout(240, 400, wide)).toEqual({ screen: { x: 0, y: 0, width: 240, height: 135 }, speaker: "tile", strip: { x: 0, y: 139, width: 240, height: 261 } });
  });

  it("shows the screen alone when it fills the window", () => {
    expect(shareLayout(400, 225, wide)).toEqual({ screen: { x: 0, y: 0, width: 400, height: 225 }, speaker: "none" });
    expect(shareLayout(400, 264, 4 / 5)).toMatchObject({ speaker: "none", screen: { height: 264 } });
  });
});
