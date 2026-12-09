// A phone that moves from Wi-Fi to cellular, or to another Wi-Fi, learns it at once from the OS (NWPathMonitor on iOS,
// ConnectivityManager on Android), which expo-network reports. The SFU client then restarts ICE instead of waiting
// for the old path's consent to run out.
import { settleNetworkChanges } from "@q9labsai/chalk-client";
import * as Network from "expo-network";

type NetworkState = { readonly type?: string; readonly isConnected?: boolean };
export type NetworkApi = {
  readonly addNetworkStateListener: (listener: (state: NetworkState) => void) => unknown;
  readonly getNetworkStateAsync: () => Promise<NetworkState>;
  readonly getIpAddressAsync: () => Promise<string>;
};

/**
 * One subscription for the app's lifetime, shared by every call. It is never removed: on iOS, expo-network cancels its only
 * path monitor when the last listener goes and cannot start it again. The current network is read once at the start,
 * because Android does not replay it to a new listener, and on Wi-Fi the device address is part of a network's identity, so a move
 * between two Wi-Fi networks counts even when no disconnected report comes between them.
 */
export function createNativeNetworkPaths(api: NetworkApi): (onChange: () => void) => () => void {
  const listeners = new Set<() => void>();
  let path: string | undefined;
  let connected = true;
  let reading: Promise<void> = Promise.resolve();
  const observe = (reported?: NetworkState) => {
    reading = reading.then(async () => {
      const state = reported ?? (await api.getNetworkStateAsync());
      connected = state.isConnected === true;
      // Android reads the address from Wi-Fi whatever the active network is, so it identifies only a Wi-Fi path.
      const address = connected && state.type === "WIFI" ? await api.getIpAddressAsync().catch(() => "") : "";
      const next = `${state.type ?? "unknown"}:${connected}:${address}`;
      const changed = path !== undefined && next !== path;
      path = next;
      if (changed) for (const listener of listeners) listener();
    });
    reading = reading.catch(() => undefined);
  };
  api.addNetworkStateListener(observe);
  observe();
  return (onChange) => {
    const settle = settleNetworkChanges(onChange, () => connected);
    listeners.add(settle.changed);
    return () => {
      listeners.delete(settle.changed);
      settle.stop();
    };
  };
}

let shared: ((onChange: () => void) => () => void) | undefined;

/** Calls onChange when the device moves to another network. */
export function watchNativeNetwork(onChange: () => void): () => void {
  shared ??= createNativeNetworkPaths(Network);
  return shared(onChange);
}
