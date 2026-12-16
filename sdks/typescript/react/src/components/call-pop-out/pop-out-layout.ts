/** A tile's place in the floating window, in CSS pixels from its top-left corner. */
export interface SeatRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface SeatLayoutInput {
  readonly width: number;
  readonly height: number;
  /** How many other people are in the call. */
  readonly people: number;
  /** The most seats this device draws: 4, or 2 on a low-tier device. */
  readonly maxSeats: number;
  /** How many seats the window showed last, so a slow drag across a threshold doesn't flicker between counts. */
  readonly previousSeats?: number;
}

export const SEAT_GUTTER = 4;
export const SEAT_MIN_WIDTH = 144;
export const SEAT_MIN_HEIGHT = 104;
/** A window must be this much past the minimum before it gains a seat; it loses one as soon as a tile falls below it. */
export const SEAT_HYSTERESIS = 12;
export const MAX_SEATS = 4;
export const LOW_TIER_MAX_SEATS = 2;

/**
 * Where the window's people sit. Wide and square windows put two side by side, three as two over one (every tile the
 * same size, so nobody looks demoted), and four in a 2×2 grid. Tall windows stack them. A window too small for every
 * tile at the minimum size shows fewer seats; the caller lists the rest as "+N".
 */
export function seatLayout({ width, height, people, maxSeats, previousSeats }: SeatLayoutInput): readonly SeatRect[] {
  const wanted = Math.max(0, Math.min(people, maxSeats));
  for (let seats = wanted; seats > 1; seats -= 1) {
    const rects = arrange(seats, width, height);
    // Growing past what was shown needs the extra margin; keeping or shrinking only needs the minimum.
    const margin = previousSeats !== undefined && seats > previousSeats ? SEAT_HYSTERESIS : 0;
    if (rects.every((rect) => rect.width >= SEAT_MIN_WIDTH + margin && rect.height >= SEAT_MIN_HEIGHT + margin)) return rects;
  }
  return wanted === 0 ? [] : arrange(1, width, height);
}

function arrange(seats: number, width: number, height: number): readonly SeatRect[] {
  const tall = height > width;
  if (seats === 1) return [{ x: 0, y: 0, width, height }];
  if (tall && (seats < 4 || stackFits(4, height))) return grid(seats, 1, seats, width, height);
  if (seats === 2) return grid(2, 2, 1, width, height);
  if (seats === 3) {
    // Two over one, the bottom tile centred at the same size as the top two.
    const [first, second, third] = grid(4, 2, 2, width, height);
    if (!first || !second || !third) return [];
    return [first, second, { ...third, x: Math.round((width - third.width) / 2) }];
  }
  return grid(seats, 2, 2, width, height);
}

const stackFits = (seats: number, height: number) => (height - SEAT_GUTTER * (seats - 1)) / seats >= SEAT_MIN_HEIGHT;

function grid(seats: number, columns: number, rows: number, width: number, height: number): readonly SeatRect[] {
  const tileWidth = Math.floor((width - SEAT_GUTTER * (columns - 1)) / columns);
  const tileHeight = Math.floor((height - SEAT_GUTTER * (rows - 1)) / rows);
  return Array.from({ length: seats }, (_, index) => ({
    x: (index % columns) * (tileWidth + SEAT_GUTTER),
    y: Math.floor(index / columns) * (tileHeight + SEAT_GUTTER),
    width: tileWidth,
    height: tileHeight,
  }));
}

/** How the speaker sits beside a shared screen: a full tile, a live thumbnail with their name, a name bar, or not at all. */
export type ShareSpeaker = "tile" | "thumbnail" | "bar" | "none";

export interface ShareLayout {
  readonly screen: SeatRect;
  readonly speaker: ShareSpeaker;
  /** The space left under the screen, where the speaker is drawn; absent for "none". */
  readonly strip?: SeatRect;
}

/** The leftover strip under a screen must be this tall for a live thumbnail; shorter strips get a name bar. */
export const SHARE_THUMBNAIL_MIN = 56;
export const SHARE_BAR_MIN = 24;

/**
 * Lays out a remote shared screen. The screen is never cropped: it fills the width at its own shape, pinned to the top,
 * and the speaker takes whatever is left underneath, never covering the screen. A tall window has room for a real tile; a
 * 400×264 window leaves a strip for a name bar; a window the screen fills shows the screen alone.
 */
export function shareLayout(width: number, height: number, aspect: number): ShareLayout {
  const screenHeight = Math.min(height, Math.round(width / aspect));
  const left = height - screenHeight;
  const strip = { x: 0, y: screenHeight, width, height: left };
  if (left >= SEAT_MIN_HEIGHT + SEAT_GUTTER) return { screen: { x: 0, y: 0, width, height: screenHeight }, speaker: "tile", strip: { ...strip, y: screenHeight + SEAT_GUTTER, height: left - SEAT_GUTTER } };
  if (left >= SHARE_THUMBNAIL_MIN) return { screen: { x: 0, y: 0, width, height: screenHeight }, speaker: "thumbnail", strip };
  if (left >= SHARE_BAR_MIN) return { screen: { x: 0, y: 0, width, height: screenHeight }, speaker: "bar", strip };
  return { screen: { x: 0, y: 0, width, height }, speaker: "none" };
}
