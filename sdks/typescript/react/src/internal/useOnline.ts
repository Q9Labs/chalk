import { useSyncExternalStore } from "react";

/** Whether the browser says the device has a network. */
export function useOnline(): boolean {
  return useSyncExternalStore(subscribe, readOnline, () => true);
}

function subscribe(onChange: () => void): () => void {
  globalThis.addEventListener?.("online", onChange);
  globalThis.addEventListener?.("offline", onChange);
  return () => {
    globalThis.removeEventListener?.("online", onChange);
    globalThis.removeEventListener?.("offline", onChange);
  };
}

function readOnline(): boolean {
  return globalThis.navigator?.onLine ?? true;
}
