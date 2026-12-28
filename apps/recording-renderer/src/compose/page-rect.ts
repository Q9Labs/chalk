import type { Rect } from "./layout.js";
import type { PageView } from "./presented-files.js";

const FULL_PAGE = 100;
const PAGE_UNITS = 65_535;

/** Where a whole page lies so that `rect` shows what the presenter saw. A zoomed page can reach far outside `rect`. */
export function pageRect(page: { readonly width: number; readonly height: number }, rect: Rect, view: PageView | undefined): Rect {
  if (view === undefined || view.zoom === FULL_PAGE) {
    const scale = Math.min(rect.width / page.width, rect.height / page.height);
    const width = page.width * scale;
    const height = page.height * scale;
    return { x: rect.x + (rect.width - width) / 2, y: rect.y + (rect.height - height) / 2, width, height };
  }
  const width = (rect.width * view.zoom) / FULL_PAGE;
  const height = (width * page.height) / page.width;
  return {
    x: scrolled(rect.x, rect.width, width, view.center?.x),
    y: scrolled(rect.y, rect.height, height, view.center?.y),
    width,
    height,
  };
}

/** Puts `center` in the middle without scrolling past either end. A page smaller than its area sits in the middle. */
function scrolled(start: number, room: number, length: number, center: number | undefined): number {
  if (length <= room) return start + (room - length) / 2;
  if (center === undefined) return start;
  return Math.min(start, Math.max(start + room - length, start + room / 2 - (center / PAGE_UNITS) * length));
}
