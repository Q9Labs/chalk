import type { Rect } from "./layout.js";

/** What a whiteboard looks like at one revision: where all of it is, and where it just changed. */
export interface BoardStep {
  readonly atMs: number;
  /** Absent while the board is empty. */
  readonly all?: Rect;
  readonly changed?: Rect;
}

/** Design pixels per board unit below which writing is too small to read; the board's normal text is 20 units tall. */
const READABLE = 0.6;
const FOLLOW_SCALE = 1;
/** Writing closer to the edge than this share of the view moves it. */
const EDGE = 0.04;
const PADDING = 24;
/** Room left around a whole board, so it does not move with every stroke that makes it bigger. */
const SPARE = 1.12;
/** Writing this recent stays in view with the newest, as far as both can be read. A second jump this soon is two people writing apart, and the view widens to hold both. */
const RECENT_MS = 8_000;
/** A view this many times wider than the writing needs closes in again. */
const TOO_WIDE = 1.8;

/**
 * Where to look on a whiteboard, in board units. A board that can be read whole
 * is shown whole. A bigger one is followed: the view stays still while the
 * writing stays inside it, and moves only when it leaves.
 */
export function createWhiteboardCamera(width: number, height: number): (step: BoardStep) => Rect {
  let view: Rect | undefined;
  let recent: readonly RecentWriting[] = [];
  let jumpedAtMs = Number.NEGATIVE_INFINITY;
  /** Leaves enough room around the writing that it does not already touch the edge that moves the view. */
  const closeUp = (writing: Rect): Rect => framed(pad(writing, Math.max(PADDING * 2, EDGE * 1.5 * Math.max(writing.width, (writing.height * width) / height))), width, height, FOLLOW_SCALE);

  const wholeBoard = (all: Rect, whole: Rect): Rect => {
    const closest = width / FOLLOW_SCALE;
    if (view !== undefined && contains(view, all) && view.width <= Math.max(closest, whole.width * SPARE * SPARE)) return view;
    return scaled(whole, Math.max(SPARE, closest / whole.width));
  };

  const followed = (atMs: number, changed: Rect, whole: Rect): Rect => {
    recent = [...recent.filter((item) => item.atMs > atMs - RECENT_MS), { atMs, rect: changed }];
    const writing = heldTogether(changed, recent, (rect) => atMs - jumpedAtMs < RECENT_MS || closeUp(rect).width <= width / READABLE);
    const wanted = closeUp(writing);
    if (view !== undefined && contains(scaled(view, 1 - EDGE * 2), writing) && view.width <= wanted.width * TOO_WIDE) return view;
    // The next line down is not a jump; a corner of the board a whole view away is.
    if (view !== undefined && !overlaps(scaled(view, 3), writing)) jumpedAtMs = atMs;
    return wanted.width >= whole.width ? whole : wanted;
  };

  return ({ atMs, all, changed }) => {
    if (all === undefined) return (view ??= { x: 0, y: 0, width, height });
    const whole = framed(pad(all, PADDING), width, height, Number.POSITIVE_INFINITY);
    if (width / whole.width >= READABLE) {
      recent = [];
      return (view = wholeBoard(all, whole));
    }
    if (changed === undefined) return (view = view !== undefined && overlaps(view, all) ? view : whole);
    return (view = followed(atMs, changed, whole));
  };
}

interface RecentWriting {
  readonly atMs: number;
  readonly rect: Rect;
}

/** Adds recent writing to the newest, latest first, as long as `readable` allows. */
function heldTogether(newest: Rect, recent: readonly RecentWriting[], readable: (rect: Rect) => boolean): Rect {
  let writing = newest;
  for (const { rect } of recent.toReversed()) {
    const more = union(writing, rect);
    if (!readable(more)) break;
    writing = more;
  }
  return writing;
}

export function union(left: Rect, right: Rect): Rect {
  const x = Math.min(left.x, right.x);
  const y = Math.min(left.y, right.y);
  return { x, y, width: Math.max(left.x + left.width, right.x + right.width) - x, height: Math.max(left.y + left.height, right.y + right.height) - y };
}

/** A view on its way from one place to another, slow at both ends. */
export function between(from: Rect, to: Rect, progress: number): Rect {
  const eased = progress < 0.5 ? 4 * progress ** 3 : 1 - (-2 * progress + 2) ** 3 / 2;
  const mix = (left: number, right: number): number => left + (right - left) * eased;
  return { x: mix(from.x, to.x), y: mix(from.y, to.y), width: mix(from.width, to.width), height: mix(from.height, to.height) };
}

export function overlaps(left: Rect, right: Rect): boolean {
  return left.x <= right.x + right.width && right.x <= left.x + left.width && left.y <= right.y + right.height && right.y <= left.y + left.height;
}

/** The smallest view in the picture's shape that holds `rect`, no closer than `closest` pixels per unit. */
function framed(rect: Rect, width: number, height: number, closest: number): Rect {
  const scale = Math.min(width / rect.width, height / rect.height, closest);
  const size = { width: width / scale, height: height / scale };
  return { x: rect.x + (rect.width - size.width) / 2, y: rect.y + (rect.height - size.height) / 2, ...size };
}

function scaled(rect: Rect, factor: number): Rect {
  return { x: rect.x + (rect.width * (1 - factor)) / 2, y: rect.y + (rect.height * (1 - factor)) / 2, width: rect.width * factor, height: rect.height * factor };
}

function pad(rect: Rect, amount: number): Rect {
  return { x: rect.x - amount, y: rect.y - amount, width: rect.width + amount * 2, height: rect.height + amount * 2 };
}

function contains(outer: Rect, inner: Rect): boolean {
  return inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;
}
