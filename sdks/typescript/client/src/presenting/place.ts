import type { PresentingView } from "./types";

/** A page point counts in 65,535ths of the page, as the ink on it does. */
const PAGE_UNITS = 65_535;
/** A scroll position can be read back up to a pixel away from where it was put. */
const SAME_PX = 1;

/** Where the presenter is in a file: Sync's page and zoom. */
export type PresentedPlace = { readonly page: number; readonly zoom: number };

/**
 * A viewer's own place once they leave the presenter: turning a page, zooming, or panning a zoomed page.
 * Null means they follow the presenter, page and zoom, as both change.
 */
export type AwayPlace = (PresentedPlace & { readonly panned: boolean }) | null;

export type ShownPlace = PresentedPlace & { readonly following: boolean };

export function shownPlace(presenter: PresentedPlace, away: AwayPlace): ShownPlace {
  return away ? { page: away.page, zoom: away.zoom, following: false } : { ...presenter, following: true };
}

/** Leaving the presenter starts from what the viewer sees now, so nothing jumps; landing back on the presenter's exact view follows again. */
export function leavePresenter(presenter: PresentedPlace, away: AwayPlace, change: Partial<PresentedPlace> & { readonly panned?: boolean }): AwayPlace {
  const from = away ?? { ...presenter, panned: false };
  const page = change.page ?? from.page;
  const zoom = change.zoom ?? from.zoom;
  const panned = change.panned ?? (page !== from.page ? false : from.panned);
  return !panned && page === presenter.page && zoom === presenter.zoom ? null : { page, zoom, panned };
}

/** The file on the Board: the one most recently put there. */
export function boardDocument<Document extends { readonly startedAtMs: number }>(documents: readonly Document[]): Document | undefined {
  let newest: Document | undefined;
  for (const document of documents) if (!newest || document.startedAtMs >= newest.startedAtMs) newest = document;
  return newest;
}

/** One direction of a page in the box that shows it, in the box's own units. */
export type PageAxis = {
  readonly scroll: number;
  /** The visible length. */
  readonly room: number;
  /** The length of everything that scrolls, and where the page lies in it. */
  readonly content: number;
  readonly pageStart: number;
  readonly pageLength: number;
};

/**
 * The page point in the middle of the visible part, for a `PresentingView`. Screens differ in shape, so an edge that
 * shows is reported as that edge: a presenter at the top of the page has everyone at the top.
 */
export function pageMiddle({ scroll, room, content, pageStart, pageLength }: PageAxis): PresentingView["x"] {
  const end = content - room;
  if (end <= SAME_PX) return Math.round(PAGE_UNITS / 2);
  if (scroll <= SAME_PX) return 0;
  if (scroll >= end - SAME_PX) return PAGE_UNITS;
  return Math.min(PAGE_UNITS, Math.max(0, Math.round(((scroll + room / 2 - pageStart) / pageLength) * PAGE_UNITS)));
}

/** The scroll position that puts `middle` in the middle, as far as the page reaches. */
export function scrollToMiddle({ room, content, pageStart, pageLength }: Omit<PageAxis, "scroll">, middle: number): number {
  const end = Math.max(0, content - room);
  if (middle <= 0) return 0;
  if (middle >= PAGE_UNITS) return end;
  return Math.min(end, Math.max(0, pageStart + (middle / PAGE_UNITS) * pageLength - room / 2));
}
