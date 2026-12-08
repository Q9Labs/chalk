// A device that moves to another network (Wi-Fi to cellular, or to another Wi-Fi) keeps sending media from an address that is
// gone until ICE notices the silence: consent runs out after about 5 s, then the disconnected path waits 2 s for its restart.
// The browser hears about the new network at once, so the SFU client restarts ICE as soon as the change settles.
import { NETWORK_CHANGE_SETTLE_MS } from "./sfu-limits";

type ConnectionInformation = EventTarget & { readonly type?: string };

/** Browsers fire `online` when a network comes back, and some report a new connection type. Estimate-only changes are ignored. */
export function watchBrowserNetwork(onChange: () => void): () => void {
  const page = globalThis.window;
  if (!page?.addEventListener) return () => undefined;
  const connection = (globalThis.navigator as { readonly connection?: ConnectionInformation } | undefined)?.connection;
  let type = connection?.type;
  let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
  const settle = () => {
    if (timer !== undefined) globalThis.clearTimeout(timer);
    timer = globalThis.setTimeout(() => {
      timer = undefined;
      if (globalThis.navigator?.onLine !== false) onChange();
    }, NETWORK_CHANGE_SETTLE_MS);
  };
  const onConnection = () => {
    if (connection?.type === type) return;
    type = connection?.type;
    settle();
  };
  page.addEventListener("online", settle);
  connection?.addEventListener("change", onConnection);
  return () => {
    if (timer !== undefined) globalThis.clearTimeout(timer);
    page.removeEventListener("online", settle);
    connection?.removeEventListener("change", onConnection);
  };
}
