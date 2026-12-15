import type { BoardSurface, CallTheme, PenColor } from "./board-model";

/** One rendered page of a file, as the file service describes it. */
export type BoardFilePage = { readonly page: number; readonly width: number; readonly height: number; readonly thumbnailUrl?: string };

/** A file the service has taken in: its pages, and a way to fetch one page's image once it is rendered. */
export type BoardFileSource = {
  readonly fileName: string;
  readonly pageCount: number;
  readonly pages: readonly BoardFilePage[];
  readonly load: (page: number, signal: AbortSignal) => Promise<Blob>;
};

/** Puts files on the Board as pages: the host turns a chosen file into pages, and the Board places the ones the person picks. */
export type BoardFileImport = {
  /** The file input's accept list. */
  readonly accept: string;
  readonly prepare: (file: File, signal: AbortSignal) => Promise<BoardFileSource>;
};

/** Pages placed in one go. Each one is a full-size image, so a 100-page textbook would stall a low-end laptop or tablet; a teacher picks the next range later. */
export const BOARD_PAGE_CAP = 10;
/** Board units for a page's width: legible at 100% zoom, and the rendered 1600 px image stays sharp on a 2x screen. */
export const BOARD_PAGE_WIDTH = 800;
const PAGE_GAP = 48;
const CONTENT_GAP = 120;

export type PageRange = { readonly from: number; readonly to: number };

/** The range a person asked for, kept inside the file and the cap. */
export function clampPageRange(pageCount: number, from: number, to: number): PageRange {
  const count = Math.max(1, Math.floor(pageCount));
  const start = Math.min(count, Math.max(1, Math.floor(Number.isFinite(from) ? from : 1)));
  const wanted = Math.max(start, Math.floor(Number.isFinite(to) ? to : start));
  return { from: start, to: Math.min(count, wanted, start + BOARD_PAGE_CAP - 1) };
}

/** Whether a file is small enough to place whole, with no page picker. */
export function placesWhole(pageCount: number): boolean {
  return pageCount <= BOARD_PAGE_CAP;
}

type Box = { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
export type PageSlot = Box & { readonly page: number };

/** Pages stack top to bottom in one column, to the right of whatever is already drawn, so nothing lands on anyone's ink. */
export function pageSlots(existing: readonly Box[], pages: readonly Pick<BoardFilePage, "page" | "width" | "height">[]): PageSlot[] {
  const right = existing.length ? Math.max(...existing.map((box) => box.x + Math.max(0, box.width))) + CONTENT_GAP : 0;
  const top = existing.length ? Math.min(...existing.map((box) => box.y)) : 0;
  let y = top;
  return pages.map(({ page, width, height }) => {
    const scaled = width > 0 && height > 0 ? Math.round((BOARD_PAGE_WIDTH * height) / width) : Math.round(BOARD_PAGE_WIDTH * 1.294);
    const slot = { page, x: right, y, width: BOARD_PAGE_WIDTH, height: scaled };
    y += scaled + PAGE_GAP;
    return slot;
  });
}

/** Marks an element as a placed file page, so the Board can find and remove the pages later. */
export type BoardPageData = { readonly chalkPage: { readonly fileName: string; readonly page: number } };

export function isBoardPage(element: { readonly customData?: Record<string, unknown> | null }): boolean {
  const data = element.customData?.chalkPage;
  return typeof data === "object" && data !== null;
}

/** A file the host refuses with a reason the person can act on, such as an unsupported type; the Board shows its message as it is. */
export class BoardFileRefusal extends Error {
  override readonly name = "BoardFileRefusal";
}

/**
 * Pages are white, and Ink on a chalkboard or a dark board is near-white, so marks would vanish on the page. Placing
 * pages hands such a person the red pen a teacher marks a worksheet with; any colour they picked themselves stays.
 */
export function pagePenColor(color: PenColor, surface: BoardSurface, theme: CallTheme): PenColor {
  const lightInk = surface === "chalkboard" || (surface !== "paper" && theme === "dark");
  return color === "ink" && lightInk ? "red" : color;
}
