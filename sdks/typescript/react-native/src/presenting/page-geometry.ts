import { pageMiddle, scrollToMiddle, type PageAxis, type PresentingView } from "@q9labsai/chalk-client";
import type { Frame } from "../motion/MovingFrame";

export type PageSize = { readonly width: number; readonly height: number };

/** The tile that shows a page. `top` and `bottom` are kept clear for the controls over it. */
export type PageBox = PageSize & { readonly top: number; readonly bottom: number };

/** Part of a page: `zoom` as Sync counts it, and the page point in the middle. A null view is the start of the page. */
export type PagePart = { readonly zoom: number; readonly view: PresentingView | null };

/** What two fingers, or one, did since the last event: the page point under `from` goes to `to`, `scale` times as large. */
export type PageMove = { readonly scale: number; readonly from: { readonly x: number; readonly y: number }; readonly to: { readonly x: number; readonly y: number } };

/** Sync's zoom for the whole page in view. Any other zoom is the page's width in percent of the box's width, as on the web. */
export const FIT = 100;
const MAX_ZOOM = 400;
/** A pinch that ends this close to the whole page means the whole page. */
const FIT_SNAP = 1.03;

const START: PresentingView = { x: 0, y: 0 };
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

type Axis = Omit<PageAxis, "scroll">;

function axis(room: number, pageLength: number, before = 0, after = 0): Axis {
  const spare = room - before - after - pageLength;
  return { room, content: Math.max(room, before + pageLength + after), pageStart: before + Math.max(0, spare / 2), pageLength };
}

function axes(box: PageBox, page: PageSize, width: number): { readonly x: Axis; readonly y: Axis } {
  return { x: axis(box.width, width), y: axis(box.height, (width * page.height) / page.width, box.top, box.bottom) };
}

function fitWidth(box: PageBox, page: PageSize): number {
  return Math.min(box.width, (Math.max(1, box.height - box.top - box.bottom) * page.width) / page.height);
}

/** Where the page lies in the box to show this part of it. */
export function pageFrame(box: PageBox, page: PageSize, { zoom, view }: PagePart): Frame {
  const { x, y } = axes(box, page, zoom === FIT ? fitWidth(box, page) : (box.width * zoom) / 100);
  const middle = view ?? START;
  return { x: x.pageStart - scrollToMiddle(x, middle.x), y: y.pageStart - scrollToMiddle(y, middle.y), width: x.pageLength, height: y.pageLength };
}

/** The page after a gesture, no smaller than the whole page and with no edge pulled away from the side of the box. */
export function movePage(box: PageBox, page: PageSize, frame: Frame, { scale, from, to }: PageMove): Frame {
  const fit = fitWidth(box, page);
  const width = clamp(frame.width * scale, Math.min(fit, frame.width), Math.max((box.width * MAX_ZOOM) / 100, frame.width));
  const grown = width / frame.width;
  const { x, y } = axes(box, page, width);
  const place = ({ room, content, pageStart }: Axis, start: number, under: number, over: number) => pageStart - clamp(pageStart - (over - (under - start) * grown), 0, content - room);
  return { x: place(x, frame.x, from.x, to.x), y: place(y, frame.y, from.y, to.y), width, height: y.pageLength };
}

/** The part of the page a frame shows. */
export function pagePart(box: PageBox, page: PageSize, frame: Frame): PagePart {
  if (frame.width <= fitWidth(box, page) * FIT_SNAP) return { zoom: FIT, view: null };
  const { x, y } = axes(box, page, frame.width);
  return { zoom: (frame.width / box.width) * 100, view: { x: pageMiddle({ ...x, scroll: x.pageStart - frame.x }), y: pageMiddle({ ...y, scroll: y.pageStart - frame.y }) } };
}

/** What a double tap does: the whole page, or twice as large around the finger. */
export function toggleZoom(box: PageBox, page: PageSize, part: PagePart, at: { readonly x: number; readonly y: number }): PagePart {
  if (part.zoom !== FIT) return { zoom: FIT, view: null };
  return pagePart(box, page, movePage(box, page, pageFrame(box, page, part), { scale: 2, from: at, to: at }));
}
