/** Where the presenter is: Sync's page and zoom for the file on the Board. */
export interface PresenterView {
  readonly page: number;
  readonly zoom: number;
}

/**
 * A student's own place once they leave the presenter: turning a page, zooming, or panning a zoomed page.
 * Null means they follow the presenter, page and zoom, as both change.
 */
export type AwayView = (PresenterView & { readonly panned: boolean }) | null;

export interface ShownView extends PresenterView {
  readonly following: boolean;
}

export function shownView(presenter: PresenterView, away: AwayView): ShownView {
  return away ? { page: away.page, zoom: away.zoom, following: false } : { ...presenter, following: true };
}

/** Leaving the presenter starts from what the student sees now, so nothing jumps; landing back on the presenter's exact view follows again. */
export function leave(presenter: PresenterView, away: AwayView, change: Partial<PresenterView> & { readonly panned?: boolean }): AwayView {
  const from = away ?? { ...presenter, panned: false };
  const page = change.page ?? from.page;
  const zoom = change.zoom ?? from.zoom;
  const panned = change.panned ?? (page !== from.page ? false : from.panned);
  return !panned && page === presenter.page && zoom === presenter.zoom ? null : { page, zoom, panned };
}
