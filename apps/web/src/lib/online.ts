import { useSyncExternalStore } from "react";

const PROBE_MS = 5_000;
const listeners = new Set<() => void>();
let online = true;
let checking = false;

/** What the browser says about the network, which can be wrong. */
export const browserSaysOnline = () => globalThis.navigator?.onLine !== false;

/**
 * Settles whether the device is online, tells the listeners, and looks again until it is. Some browsers call a device
 * with an unusual network adapter offline while it works, so "offline" counts only once a request fails too.
 */
async function check(): Promise<void> {
  if (checking) return;
  checking = true;
  online =
    browserSaysOnline() ||
    (await fetch("/favicon.ico", { method: "HEAD", cache: "no-store", signal: AbortSignal.timeout(PROBE_MS) }).then(
      () => true,
      browserSaysOnline, // The network may have come back while the request failed.
    ));
  checking = false;
  if (!online && listeners.size) setTimeout(check, PROBE_MS);
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  globalThis.addEventListener("online", check);
  globalThis.addEventListener("offline", check);
  if (!browserSaysOnline()) void check();
  return () => {
    listeners.delete(listener);
  };
}

/** Whether the device has a network. */
export function useOnline(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => online,
    () => true,
  );
}

/** Resolves once the device has a network, which is at once while the browser says so. An abort ends the wait for good. */
export function onceOnline(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (browserSaysOnline()) return resolve();
    const stop = subscribe(() => {
      if (!online) return;
      stop();
      resolve();
    });
    signal?.addEventListener("abort", stop);
  });
}
