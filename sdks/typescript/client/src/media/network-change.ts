// A device that moves to another network (Wi-Fi to cellular, or to another Wi-Fi) keeps sending media from an address that is
// gone until ICE notices the silence: consent runs out after about 5 s, then the disconnected path waits 2 s for its restart.
// The browser hears about the new network at once, so the SFU client restarts ICE as soon as the change settles.
import { NETWORK_CHANGE_SETTLE_MS } from "./sfu-limits";

type ConnectionInformation = EventTarget & { readonly type?: string };

/** Calls onChange once a burst of network events has been quiet for NETWORK_CHANGE_SETTLE_MS, if the device is online then. */
export function settleNetworkChanges(onChange: () => void, online: () => boolean): { readonly changed: () => void; readonly stop: () => void } {
  let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
  const stop = () => {
    if (timer !== undefined) globalThis.clearTimeout(timer);
    timer = undefined;
  };
  const changed = () => {
    stop();
    timer = globalThis.setTimeout(() => {
      timer = undefined;
      if (online()) onChange();
    }, NETWORK_CHANGE_SETTLE_MS);
  };
  return { changed, stop };
}

/** Browsers fire `online` when a network comes back, and some report a new connection type. Estimate-only changes are ignored. */
export function watchBrowserNetwork(onChange: () => void): () => void {
  const page = globalThis.window;
  if (!page?.addEventListener) return () => undefined;
  const connection = (globalThis.navigator as { readonly connection?: ConnectionInformation } | undefined)?.connection;
  let type = connection?.type;
  const settle = settleNetworkChanges(onChange, () => globalThis.navigator?.onLine !== false);
  const onConnection = () => {
    if (connection?.type === type) return;
    type = connection?.type;
    settle.changed();
  };
  page.addEventListener("online", settle.changed);
  connection?.addEventListener("change", onConnection);
  return () => {
    settle.stop();
    page.removeEventListener("online", settle.changed);
    connection?.removeEventListener("change", onConnection);
  };
}
