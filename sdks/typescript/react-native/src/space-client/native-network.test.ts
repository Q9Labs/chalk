import { afterEach, expect, it, vi } from "vitest";
import { watchNativeNetwork } from "./native-network";

type Report = { readonly type: string; readonly isConnected: boolean; readonly isInternetReachable: boolean };

afterEach(() => vi.useRealTimers());

function phone() {
  vi.useFakeTimers();
  let report: (state: Report) => void = () => {};
  let removed = false;
  const changes: number[] = [];
  const stop = watchNativeNetwork(
    () => changes.push(Date.now()),
    (listener) => {
      report = listener as (state: Report) => void;
      return { remove: () => (removed = true) };
    },
  );
  const path = (type: string, isConnected = true) => report({ type, isConnected, isInternetReachable: isConnected });
  return { path, changes, stop, removed: () => removed };
}

it("treats the first report as the current path, not a change", () => {
  const p = phone();
  p.path("WIFI");
  vi.advanceTimersByTime(1000);
  expect(p.changes).toHaveLength(0);
});

it("reports one change when Wi-Fi drops and cellular comes up", () => {
  const p = phone();
  p.path("WIFI");
  p.path("NONE", false);
  vi.advanceTimersByTime(100);
  p.path("CELLULAR");
  vi.advanceTimersByTime(1000);
  expect(p.changes).toHaveLength(1);
});

it("waits while the phone has no network, and a repeat of the same path changes nothing", () => {
  const p = phone();
  p.path("WIFI");
  p.path("WIFI");
  p.path("NONE", false);
  vi.advanceTimersByTime(1000);
  expect(p.changes).toHaveLength(0);
});

it("stops listening when asked", () => {
  const p = phone();
  p.path("WIFI");
  p.path("CELLULAR");
  p.stop();
  vi.advanceTimersByTime(1000);
  expect(p.changes).toHaveLength(0);
  expect(p.removed()).toBe(true);
});
