/* @vitest-environment jsdom */
/// <reference types="vitest/jsdom" />

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HomeCountdown } from "./HomeCountdown";

let view: ReturnType<typeof createRoot> | undefined;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.appendChild(host);
});

afterEach(() => {
  act(() => view?.unmount());
  view = undefined;
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("counts down on an ended call and goes home once", () => {
  let homes = 0;
  view = createRoot(host);
  act(() => view?.render(<HomeCountdown onHome={() => homes++} seconds={3} />));
  expect(host.textContent).toBe("Taking you to the home page in 3 s");
  act(() => vi.advanceTimersByTime(1000));
  expect(host.textContent).toBe("Taking you to the home page in 2 s");
  expect(homes).toBe(0);
  act(() => vi.advanceTimersByTime(2000));
  expect(homes).toBe(1);
  expect(host.textContent).toBe("Taking you to the home page…");
  act(() => vi.advanceTimersByTime(10_000));
  expect(homes).toBe(1);
});

it("does not go home after it is taken off the screen", () => {
  let homes = 0;
  view = createRoot(host);
  act(() => view?.render(<HomeCountdown onHome={() => homes++} seconds={3} />));
  act(() => view?.render(<></>));
  act(() => vi.advanceTimersByTime(10_000));
  expect(homes).toBe(0);
});
