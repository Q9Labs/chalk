import { afterEach, expect, it, vi } from "vitest";
import { createNativeNetworkPaths } from "./native-network";

type State = { readonly type: string; readonly isConnected: boolean };

afterEach(() => vi.useRealTimers());

async function phone(start: State, address = "10.0.0.2") {
  vi.useFakeTimers();
  let report: (state: State) => void = () => {};
  let subscriptions = 0;
  const device = { state: start, address };
  const watch = createNativeNetworkPaths({
    addNetworkStateListener: (listener) => {
      subscriptions += 1;
      report = listener as (state: State) => void;
      return { remove: () => undefined };
    },
    getNetworkStateAsync: async () => device.state,
    getIpAddressAsync: async () => device.address,
  });
  const changes: string[] = [];
  const stop = watch(() => changes.push("change"));
  // The watcher reads the current network once at the start.
  await vi.advanceTimersByTimeAsync(0);
  const move = async (state: State, newAddress = device.address) => {
    device.state = state;
    device.address = newAddress;
    report(state);
    await vi.advanceTimersByTimeAsync(1000);
  };
  return { watch, move, changes, stop, subscriptions: () => subscriptions };
}

const WIFI = { type: "WIFI", isConnected: true };
const CELLULAR = { type: "CELLULAR", isConnected: true };
const NONE = { type: "NONE", isConnected: false };

it("knows the current network before any report, so the first report can be the handoff", async () => {
  const p = await phone(WIFI);
  await p.move(CELLULAR, "100.64.0.9");
  expect(p.changes).toHaveLength(1);
});

it("counts a move between two Wi-Fi networks by the device address", async () => {
  const p = await phone(WIFI);
  await p.move(WIFI, "192.168.1.20");
  expect(p.changes).toHaveLength(1);
});

it("ignores a Wi-Fi address change while the phone stays on cellular", async () => {
  const p = await phone(CELLULAR, "0.0.0.0");
  await p.move(CELLULAR, "192.168.4.2");
  expect(p.changes).toHaveLength(0);
});

it("ignores a repeat of the same network and waits while the phone has none", async () => {
  const p = await phone(WIFI);
  await p.move(WIFI);
  await p.move(NONE, "");
  expect(p.changes).toHaveLength(0);
  await p.move(CELLULAR, "100.64.0.9");
  expect(p.changes).toHaveLength(1);
});

it("keeps its one subscription when calls stop watching, and serves the next call", async () => {
  const p = await phone(WIFI);
  p.stop();
  await p.move(CELLULAR, "100.64.0.9");
  expect(p.changes).toHaveLength(0);
  const next: string[] = [];
  p.watch(() => next.push("change"));
  await p.move(WIFI, "192.168.1.20");
  expect(next).toHaveLength(1);
  expect(p.subscriptions()).toBe(1);
});
