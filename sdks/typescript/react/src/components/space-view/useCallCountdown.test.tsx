// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useCallCountdown } from "./useCallCountdown";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: Date.parse("2026-12-23T14:00:00.000Z") });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function Countdown({ deadline, onWarning }: { readonly deadline: string; readonly onWarning: (minutes: number) => void }) {
  useCallCountdown(deadline, onWarning);
  return null;
}

it("hears each warning once, as its threshold is crossed, so the call can chime for the last five minutes and the last one", () => {
  const heard: number[] = [];
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const deadline = new Date(Date.now() + 302_000).toISOString();
  act(() => root.render(<Countdown deadline={deadline} onWarning={(minutes) => heard.push(minutes)} />));
  // Joining with 5:02 left shows the ten-minute warning without chiming for it.
  expect(heard).toEqual([]);
  act(() => void vi.advanceTimersByTime(3_000));
  expect(heard).toEqual([5]);
  act(() => void vi.advanceTimersByTime(30_000));
  expect(heard).toEqual([5]);
  act(() => void vi.advanceTimersByTime(210_000));
  expect(heard).toEqual([5, 1]);
  act(() => root.unmount());
});

it("does not chime again when the call view comes back inside a threshold, as after a reconnect", () => {
  const heard: number[] = [];
  const deadline = new Date(Date.now() + 180_000).toISOString();
  const first = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => first.render(<Countdown deadline={deadline} onWarning={(minutes) => heard.push(minutes)} />));
  act(() => first.unmount());
  const second = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => second.render(<Countdown deadline={deadline} onWarning={(minutes) => heard.push(minutes)} />));
  act(() => void vi.advanceTimersByTime(5_000));
  expect(heard).toEqual([]);
  act(() => second.unmount());
});
