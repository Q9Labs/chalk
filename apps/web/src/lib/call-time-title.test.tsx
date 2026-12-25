// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CallTimeTitle, timeLeftTitle } from "./call-time-title";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: Date.parse("2026-12-23T14:00:00.000Z") });
  document.title = "Algebra · Chalk";
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it("names the time left before the page's own title", () => {
  expect(timeLeftTitle(298, "Algebra · Chalk")).toBe("4:58 left · Algebra · Chalk");
  expect(timeLeftTitle(9, "Chalk")).toBe("0:09 left · Chalk");
});

it("counts the last five minutes down in the tab, and gives the title back when time is added", () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const at = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
  const deadline = at(302);
  act(() => root.render(<CallTimeTitle deadline={deadline} />));
  expect(document.title).toBe("Algebra · Chalk");
  act(() => void vi.advanceTimersByTime(4_000));
  expect(document.title).toBe("4:58 left · Algebra · Chalk");
  act(() => void vi.advanceTimersByTime(1_000));
  expect(document.title).toBe("4:57 left · Algebra · Chalk");
  act(() => root.render(<CallTimeTitle deadline={at(2097)} />));
  expect(document.title).toBe("Algebra · Chalk");
  act(() => root.render(<CallTimeTitle deadline={at(100)} />));
  expect(document.title).toBe("1:40 left · Algebra · Chalk");
  act(() => root.unmount());
  expect(document.title).toBe("Algebra · Chalk");
});

it("leaves a title the page set during the countdown", () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root.render(<CallTimeTitle deadline={new Date(Date.now() + 200_000).toISOString()} />));
  expect(document.title).toBe("3:20 left · Algebra · Chalk");
  document.title = "Dashboard · Chalk";
  act(() => root.unmount());
  expect(document.title).toBe("Dashboard · Chalk");
});
