import { afterEach, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ NativeModules: {}, NativeEventEmitter: class {} }));
const { NATIVE_NETWORK_SETTLE_MS, nativeHostApp, watchNativeNetwork } = await import("./host-app");

afterEach(() => vi.useRealTimers());

function nativePath() {
  const listeners = new Set<() => void>();
  return {
    events: {
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return { remove: () => void listeners.delete(listener) };
      },
    },
    change: () => listeners.forEach((listener) => listener()),
    listeners,
  };
}

it("reports a path change once it settles, well before ICE consent would run out", () => {
  vi.useFakeTimers();
  const path = nativePath();
  const restarts: number[] = [];
  watchNativeNetwork(() => restarts.push(Date.now()), path.events);
  path.change(); // Wi-Fi to cellular
  vi.advanceTimersByTime(NATIVE_NETWORK_SETTLE_MS - 1);
  expect(restarts).toHaveLength(0);
  vi.advanceTimersByTime(1);
  expect(restarts).toHaveLength(1);
  expect(NATIVE_NETWORK_SETTLE_MS).toBeLessThan(2_000);
});

it("coalesces a flapping radio into one restart", () => {
  vi.useFakeTimers();
  const path = nativePath();
  let restarts = 0;
  watchNativeNetwork(() => (restarts += 1), path.events);
  for (let flap = 0; flap < 10; flap += 1) {
    path.change();
    vi.advanceTimersByTime(NATIVE_NETWORK_SETTLE_MS - 50);
  }
  expect(restarts).toBe(0);
  vi.advanceTimersByTime(50);
  expect(restarts).toBe(1);
});

it("stops listening and drops a pending change when the media connection goes", () => {
  vi.useFakeTimers();
  const path = nativePath();
  let restarts = 0;
  const stop = watchNativeNetwork(() => (restarts += 1), path.events);
  path.change();
  stop();
  vi.advanceTimersByTime(NATIVE_NETWORK_SETTLE_MS);
  expect(restarts).toBe(0);
  expect(path.listeners.size).toBe(0);
});

it("does nothing when the app's native build lacks the module, as under Jest or Expo Go", () => {
  const stop = watchNativeNetwork(() => {
    throw new Error("no native module, no change");
  });
  stop();
  expect(nativeHostApp()).toEqual({});
});

it("reads the host app's bundle ID and version from the native module", () => {
  const module = { eventName: "x", hostAppId: "com.chalkmeet.app", appVersion: "2.4.1", addListener: () => undefined, removeListeners: () => undefined };
  expect(nativeHostApp(module)).toEqual({ hostAppId: "com.chalkmeet.app", appVersion: "2.4.1" });
  expect(nativeHostApp({ ...module, appVersion: null })).toEqual({ hostAppId: "com.chalkmeet.app" });
});
