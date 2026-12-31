import { useEffect, useState } from "react";
import { pageMiddle, scrollToMiddle, type PageAxis, type PresentingView } from "@q9labsai/chalk-client";

const START: PresentingView = { x: 0, y: 0 };
/** A scroll position can be read back up to a pixel away from where it was put. */
const SAME_PX = 1;
/** Every report goes to everyone on the call, who glide from one to the next. */
const REPORT_MS = 400;
/** The part of the way left that one frame of a glide covers. */
const GLIDE = 0.2;

export interface PageScrollInput {
  readonly page: number;
  /** Where the presenter looks. Null is the start of the page. */
  readonly view: PresentingView | null;
  /** This person sees what the presenter sees. Otherwise the page stays where they put it. */
  readonly follows: boolean;
  /** The person scrolled the page themselves. */
  readonly onMove?: () => void;
  /** Present for the presenter: tells everyone where they look. */
  readonly report?: (view: PresentingView) => void;
}

/** Scrolls a zoomed page. It knows every position it set, so any other one came from the person. */
export class PageScroll {
  #input: PageScrollInput;
  #element: HTMLElement | null = null;
  #placed = false;
  #middle: PresentingView | null = null;
  #left = 0;
  #top = 0;
  #sizes: ResizeObserver | undefined;
  #frame: number | undefined;
  #reporting: ReturnType<typeof setTimeout> | undefined;

  constructor(input: PageScrollInput) {
    this.#input = input;
  }

  attach = (element: HTMLElement | null): void => {
    this.#stopGlide();
    clearTimeout(this.#reporting);
    this.#reporting = undefined;
    this.#sizes?.disconnect();
    this.#element?.removeEventListener("scroll", this.#scrolled);
    this.#element = element;
    this.#placed = false;
    if (!element) return;
    element.addEventListener("scroll", this.#scrolled, { passive: true });
    if (typeof ResizeObserver === "undefined") return;
    // The page has no height until its picture loads, and grows with the zoom.
    this.#sizes = new ResizeObserver(() => this.#jump());
    this.#sizes.observe(element);
    if (element.firstElementChild) this.#sizes.observe(element.firstElementChild);
  };

  update(input: PageScrollInput): void {
    const before = this.#input;
    this.#input = input;
    if (!this.#element) return;
    const turned = input.page !== before.page;
    if (!this.#placed || input.follows) {
      const glides = this.#placed && !turned;
      const moved = !this.#placed || turned || !before.follows || !samePlace(this.#middle, input.view);
      this.#placed = true;
      this.#middle = input.view;
      if (moved && glides) this.#glide();
      else if (moved) this.#jump();
    } else if (turned) {
      // Sync does the same to the presenter's view: the next page starts from its top, in the same column.
      this.#middle = { x: this.#middle?.x ?? 0, y: 0 };
      this.#jump();
    }
    this.#report();
  }

  #scrolled = (): void => {
    const element = this.#element;
    if (!element || (Math.abs(element.scrollLeft - this.#left) <= SAME_PX && Math.abs(element.scrollTop - this.#top) <= SAME_PX)) return;
    this.#stopGlide();
    this.#left = element.scrollLeft;
    this.#top = element.scrollTop;
    const { x, y } = axes(element);
    this.#middle = { x: pageMiddle(x), y: pageMiddle(y) };
    this.#input.onMove?.();
    this.#report();
  };

  /** Also corrects a view that Sync took for the page before. */
  #report(): void {
    if (this.#reporting !== undefined || !this.#untold()) return;
    this.#reporting = setTimeout(() => {
      this.#reporting = undefined;
      if (this.#untold()) this.#input.report?.(this.#middle ?? START);
    }, REPORT_MS);
  }

  #untold(): boolean {
    return this.#input.report !== undefined && !samePlace(this.#middle, this.#input.view);
  }

  #jump(): void {
    this.#stopGlide();
    this.#move(1);
  }

  #glide(): void {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return this.#jump();
    this.#frame ??= requestAnimationFrame(() => {
      this.#frame = undefined;
      if (this.#move(GLIDE)) this.#glide();
    });
  }

  /** Covers this part of the way that is left, and says whether some still is. */
  #move(part: number): boolean {
    const element = this.#element;
    if (!element) return false;
    const { x, y } = axes(element);
    const middle = this.#middle ?? START;
    const left = scrollToMiddle(x, middle.x) - x.scroll;
    const top = scrollToMiddle(y, middle.y) - y.scroll;
    const last = part === 1 || (Math.abs(left) <= SAME_PX && Math.abs(top) <= SAME_PX);
    element.scrollLeft = x.scroll + left * (last ? 1 : part);
    element.scrollTop = y.scroll + top * (last ? 1 : part);
    // A browser that scrolls by whole pixels rounds the last small steps away.
    if (!last && element.scrollLeft === x.scroll && element.scrollTop === y.scroll) return this.#move(1);
    this.#left = element.scrollLeft;
    this.#top = element.scrollTop;
    return !last;
  }

  #stopGlide(): void {
    if (this.#frame !== undefined) cancelAnimationFrame(this.#frame);
    this.#frame = undefined;
  }
}

/** Returns the ref for the box that scrolls. Its first child is the page. */
export function usePageScroll(input: PageScrollInput): (element: HTMLElement | null) => void {
  const [scroll] = useState(() => new PageScroll(input));
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-ts -- [subscription] Moves the scroll box to where Sync says the presenter looks, after React has laid out the page and zoom it belongs to; a scroll position is not render output.
  useEffect(() => scroll.update(input));
  return scroll.attach;
}

function samePlace(one: PresentingView | null, other: PresentingView | null): boolean {
  const [a, b] = [one ?? START, other ?? START];
  return a.x === b.x && a.y === b.y;
}

function axes(element: HTMLElement): { readonly x: PageAxis; readonly y: PageAxis } {
  const page = element.firstElementChild instanceof HTMLElement ? element.firstElementChild : element;
  return {
    x: { scroll: element.scrollLeft, room: element.clientWidth, content: element.scrollWidth, pageStart: page.offsetLeft, pageLength: page.offsetWidth },
    y: { scroll: element.scrollTop, room: element.clientHeight, content: element.scrollHeight, pageStart: page.offsetTop, pageLength: page.offsetHeight },
  };
}
