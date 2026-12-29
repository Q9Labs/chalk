/** Where a Recording puts people: one big area, and everyone else in a column on its right. All values are on the 1280-pixel design scale. */
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface SeatedPerson {
  readonly id: string;
  readonly camera: boolean;
}

export interface RecordingLayout {
  readonly main: Rect;
  readonly column: readonly { readonly id: string; readonly rect: Rect }[];
  /** People the column has no room for, and the tile that counts them. */
  readonly more?: { readonly count: number; readonly rect: Rect };
  /** Room for an AI agent's card, under the people. */
  readonly card?: Rect;
}

const MARGIN = 8;
const GAP = 8;
const COLUMN_WIDTH = 208;
/** Wide enough to read a card in, with two people side by side above it. */
const CARD_COLUMN_WIDTH = 312;
const CARD_PEOPLE_HEIGHT = 190;
const MORE_HEIGHT = 40;
/** A camera gets about twice the room of a face on a plain tile. */
const CAMERA = { weight: 2, shortest: 118, tallest: 312 } as const;
const FACE = { weight: 1, shortest: 88, tallest: 208 } as const;

/**
 * `column` is in the order people should be seated. Shared content keeps 16:9
 * and leaves a strip beneath it, where the player shows captions.
 */
export function recordingLayout(width: number, height: number, column: readonly SeatedPerson[], sharesContent: boolean, showsCard = false): RecordingLayout {
  if (showsCard) return cardLayout(width, height, column, sharesContent);
  const mainWidth = width - MARGIN * 2 - (column.length === 0 ? 0 : COLUMN_WIDTH + GAP);
  const full: Rect = { x: MARGIN, y: MARGIN, width: mainWidth, height: height - MARGIN * 2 };
  const main = sharesContent ? contentRect(full) : full;
  const x = main.x + main.width + GAP;
  const { seated, hidden } = seat(column, main.height);
  const heights = tileHeights(
    seated.map(({ camera }) => (camera ? CAMERA : FACE)),
    main.height - GAP * (seated.length - 1) - (hidden === 0 ? 0 : MORE_HEIGHT + GAP),
  );
  const used = heights.reduce((total, tile) => total + tile + GAP, hidden === 0 ? -GAP : MORE_HEIGHT);
  let y = main.y + (main.height - used) / 2;
  const tiles = seated.map(({ id }, index) => {
    const rect = { x, y, width: COLUMN_WIDTH, height: heights[index]! };
    y += rect.height + GAP;
    return { id, rect };
  });
  return { main, column: tiles, ...(hidden === 0 ? {} : { more: { count: hidden, rect: { x, y, width: COLUMN_WIDTH, height: MORE_HEIGHT } } }) };
}

/** The first person gets the tall place, and the next two, or a count of everyone else, sit beside them. */
function cardLayout(width: number, height: number, people: readonly SeatedPerson[], sharesContent: boolean): RecordingLayout {
  const full: Rect = { x: MARGIN, y: MARGIN, width: width - MARGIN * 2 - CARD_COLUMN_WIDTH - GAP, height: height - MARGIN * 2 };
  const main = sharesContent ? contentRect(full) : full;
  const x = main.x + main.width + GAP;
  if (people.length === 0) return { main, column: [], card: { x, y: main.y, width: CARD_COLUMN_WIDTH, height: main.height } };
  const half = (CARD_COLUMN_WIDTH - GAP) / 2;
  const short = (CARD_PEOPLE_HEIGHT - GAP) / 2;
  const places: readonly Rect[] =
    people.length === 1
      ? [{ x, y: main.y, width: CARD_COLUMN_WIDTH, height: CARD_PEOPLE_HEIGHT }]
      : people.length === 2
        ? [0, 1].map((index) => ({ x: x + index * (half + GAP), y: main.y, width: half, height: CARD_PEOPLE_HEIGHT }))
        : [{ x, y: main.y, width: half, height: CARD_PEOPLE_HEIGHT }, ...[0, 1].map((index) => ({ x: x + half + GAP, y: main.y + index * (short + GAP), width: half, height: short }))];
  const seated = people.slice(0, people.length > places.length ? places.length - 1 : places.length);
  const hidden = people.length - seated.length;
  const top = main.y + CARD_PEOPLE_HEIGHT + GAP;
  return {
    main,
    column: seated.map(({ id }, index) => ({ id, rect: places[index]! })),
    ...(hidden === 0 ? {} : { more: { count: hidden, rect: places.at(-1)! } }),
    card: { x, y: top, width: CARD_COLUMN_WIDTH, height: main.y + main.height - top },
  };
}

function contentRect(full: Rect): Rect {
  const height = Math.min(full.height, (full.width * 9) / 16);
  return { ...full, y: full.y + Math.min(12, full.height - height), height };
}

function seat(people: readonly SeatedPerson[], height: number): { readonly seated: readonly SeatedPerson[]; readonly hidden: number } {
  const fits = (count: number): boolean => {
    const tiles = people.slice(0, count).reduce((total, { camera }) => total + (camera ? CAMERA : FACE).shortest + GAP, -GAP);
    return tiles + (count < people.length ? GAP + MORE_HEIGHT : 0) <= height;
  };
  let count = people.length;
  while (count > 0 && !fits(count)) count -= 1;
  return { seated: people.slice(0, count), hidden: people.length - count };
}

/** Shares `height` out by weight, holding each tile between its shortest and tallest. */
function tileHeights(tiles: readonly { readonly weight: number; readonly shortest: number; readonly tallest: number }[], height: number): readonly number[] {
  const heights = tiles.map(() => 0);
  let open = tiles.map((_, index) => index);
  let left = height;
  while (open.length > 0) {
    const unit = left / open.reduce((total, index) => total + tiles[index]!.weight, 0);
    const short = open.filter((index) => tiles[index]!.weight * unit < tiles[index]!.shortest);
    // Settle the tiles that need more than their share before the ones that need less, or the column could overflow.
    const settled = short.length > 0 ? short : open.filter((index) => tiles[index]!.weight * unit > tiles[index]!.tallest);
    for (const index of settled.length > 0 ? settled : open) heights[index] = Math.min(tiles[index]!.tallest, Math.max(tiles[index]!.shortest, tiles[index]!.weight * unit));
    if (settled.length === 0) break;
    left -= settled.reduce((total, index) => total + heights[index]!, 0);
    open = open.filter((index) => !settled.includes(index));
  }
  return heights;
}
