// @vitest-environment jsdom
import type { PresentingView } from "@q9labsai/chalk-client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { middleOf, PageScroll, scrollFor, type PageScrollInput } from "./page-scroll";

const PAGE_UNITS = 65_535;
const wide = { room: 700, content: 2_400, pageStart: 72, pageLength: 2_300 };
const tall = { room: 1_100, content: 2_400, pageStart: 72, pageLength: 2_300 };

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("puts the same page point in the middle of a screen with another shape", () => {
  const middle = middleOf({ ...wide, scroll: 800 });
  const other = scrollFor(tall, middle);
  expect(other + tall.room / 2).toBeCloseTo(800 + wide.room / 2, 0);
  expect(scrollFor(wide, middle)).toBeCloseTo(800, 0);
});

it("keeps the edges of the page at the edges of every screen", () => {
  expect(middleOf({ ...wide, scroll: 0 })).toBe(0);
  expect(scrollFor(tall, 0)).toBe(0);
  expect(middleOf({ ...wide, scroll: 1_700 })).toBe(PAGE_UNITS);
  expect(scrollFor(tall, PAGE_UNITS)).toBe(1_300);
});

it("names the middle of a page that fits, and never scrolls it", () => {
  const fits = { room: 700, content: 700, pageStart: 0, pageLength: 600 };
  expect(middleOf({ ...fits, scroll: 0 })).toBe(32_768);
  expect(scrollFor(fits, 32_768)).toBe(0);
});

/** A box that shows 1000 × 600 of a 2000 × 2600 page. */
function box(): HTMLElement {
  const element = document.createElement("div");
  const page = element.appendChild(document.createElement("div"));
  const sizes = (target: HTMLElement, values: Record<string, number>) => {
    for (const [name, value] of Object.entries(values)) Object.defineProperty(target, name, { value });
  };
  sizes(element, { clientWidth: 1_000, clientHeight: 600, scrollWidth: 2_000, scrollHeight: 2_600 });
  sizes(page, { offsetLeft: 0, offsetTop: 0, offsetWidth: 2_000, offsetHeight: 2_600 });
  return element;
}

function scrollTo(element: HTMLElement, top: number): void {
  element.scrollTop = top;
  element.dispatchEvent(new Event("scroll"));
}

const middleAt = (top: number) => ({ x: 0, y: Math.round(((top + 300) / 2_600) * PAGE_UNITS) });

function place(input: PageScrollInput) {
  const element = box();
  const scroll = new PageScroll(input);
  scroll.attach(element);
  scroll.update(input);
  return { element, scroll };
}

it("follows the presenter without taking its own scrolling for the student's", () => {
  let moves = 0;
  const onMove = () => void (moves += 1);
  const follower = { page: 1, view: middleAt(500), follows: true, onMove };
  const { element, scroll } = place(follower);
  expect(element.scrollTop).toBeCloseTo(500, 0);

  scroll.update({ ...follower, view: middleAt(1_200) });
  for (let frame = 0; frame < 60; frame += 1) {
    vi.advanceTimersByTime(17);
    element.dispatchEvent(new Event("scroll"));
  }
  expect(element.scrollTop).toBeCloseTo(1_200, 0);
  expect(moves).toBe(0);
});

it("arrives and rests in a browser that scrolls by whole pixels", () => {
  const follower = { page: 1, view: middleAt(500), follows: true };
  const { element, scroll } = place(follower);
  let top = element.scrollTop;
  Object.defineProperty(element, "scrollTop", { get: () => top, set: (value: number) => (top = Math.round(value)) });
  scroll.update({ ...follower, view: middleAt(1_200) });
  vi.advanceTimersByTime(2_000);
  expect(element.scrollTop).toBe(1_200);
  expect(vi.getTimerCount()).toBe(0);
});

it("stays where the student scrolls until they go back to the presenter", () => {
  let moves = 0;
  const onMove = () => void (moves += 1);
  const follower = { page: 1, view: middleAt(500), follows: true, onMove };
  const { element, scroll } = place(follower);
  scrollTo(element, 900);
  expect(moves).toBe(1);

  scroll.update({ ...follower, follows: false });
  scroll.update({ ...follower, follows: false, view: middleAt(1_500) });
  vi.advanceTimersByTime(1_000);
  expect(element.scrollTop).toBe(900);

  scroll.update({ ...follower, view: middleAt(1_500) });
  vi.advanceTimersByTime(1_000);
  expect(element.scrollTop).toBeCloseTo(1_500, 0);
});

it("tells where the presenter looks, at most once in 400 ms, and only what Sync does not know", () => {
  const told: PresentingView[] = [];
  const report = (view: PresentingView) => void told.push(view);
  const presenter = { page: 1, view: null, follows: false, report };
  const { element, scroll } = place(presenter);
  vi.advanceTimersByTime(1_000);
  expect(told).toEqual([]);

  for (const top of [100, 300, 700]) scrollTo(element, top);
  vi.advanceTimersByTime(400);
  expect(told).toEqual([middleAt(700)]);
  scroll.update({ ...presenter, view: middleAt(700) });
  vi.advanceTimersByTime(1_000);
  expect(told).toHaveLength(1);
});

it("starts the presenter's next page from its top, and corrects a view Sync took for the page before", () => {
  const told: PresentingView[] = [];
  const report = (view: PresentingView) => void told.push(view);
  const presenter = { page: 1, view: middleAt(700), follows: false, report };
  const { element, scroll } = place(presenter);
  scroll.update({ ...presenter, page: 2, view: { x: 0, y: 0 } });
  expect(element.scrollTop).toBe(0);
  vi.advanceTimersByTime(1_000);
  expect(told).toEqual([]);

  scroll.update({ ...presenter, page: 2, view: middleAt(700) });
  vi.advanceTimersByTime(400);
  expect(told).toEqual([{ x: 0, y: 0 }]);
});
