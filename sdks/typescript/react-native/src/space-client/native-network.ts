// A phone that moves from Wi-Fi to cellular, or to another Wi-Fi, learns it at once from the OS (NWPathMonitor on iOS,
// ConnectivityManager on Android), which expo-network reports. The SFU client then restarts ICE instead of waiting
// for the old path's consent to run out.
import { settleNetworkChanges } from "@q9labsai/chalk-client";
import { addNetworkStateListener, type NetworkState } from "expo-network";

type Subscribe = (listener: (state: NetworkState) => void) => { readonly remove: () => void };

/** Calls onChange when the device's network path changes. The first report on subscribing is the current path, not a change. */
export function watchNativeNetwork(onChange: () => void, subscribe: Subscribe = addNetworkStateListener): () => void {
  let path: string | undefined;
  let connected = true;
  const settle = settleNetworkChanges(onChange, () => connected);
  const subscription = subscribe((state) => {
    const next = `${state.type ?? "unknown"}:${state.isConnected === true}`;
    const changed = path !== undefined && next !== path;
    path = next;
    connected = state.isConnected === true;
    if (changed) settle.changed();
  });
  return () => {
    subscription.remove();
    settle.stop();
  };
}
