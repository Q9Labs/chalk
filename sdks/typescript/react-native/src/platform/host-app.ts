import { NativeEventEmitter, NativeModules } from "react-native";

type NativeHostAppModule = {
  readonly eventName: string;
  readonly hostAppId?: string | null;
  readonly appVersion?: string | null;
  readonly addListener: (eventName: string) => void;
  readonly removeListeners: (count: number) => void;
};

/** Where native network path changes arrive: the SDK's native module in an app, a fake in tests. */
export type NetworkPathEvents = { readonly subscribe: (listener: () => void) => { remove(): void } };

export type HostApp = { readonly hostAppId?: string; readonly appVersion?: string };

/** How long a run of path changes must be quiet before one ICE restart, as the browser watcher waits: a radio that flaps restarts once. */
export const NATIVE_NETWORK_SETTLE_MS = 300;

const nativeModule: NativeHostAppModule | undefined = NativeModules.ChalkHostAppModule;

/** The app's bundle ID or package name and its version, read natively. Empty under Jest or Expo Go, where the module is absent. */
export function nativeHostApp(module = nativeModule): HostApp {
  return { ...(module?.hostAppId ? { hostAppId: module.hostAppId } : {}), ...(module?.appVersion ? { appVersion: module.appVersion } : {}) };
}

function nativePathEvents(module = nativeModule): NetworkPathEvents | null {
  if (!module) return null;
  const emitter = new NativeEventEmitter(module);
  return { subscribe: (listener) => emitter.addListener(module.eventName, listener) };
}

/**
 * Tells the SFU client the device moved to another network (Wi-Fi to cellular, or a new interface or address), once the
 * change settles, so it restarts ICE at once instead of waiting about 7 s for consent to run out. The native side sends
 * only real path changes. Without the native module it never fires, and ICE's own recovery still runs.
 */
export function watchNativeNetwork(onChange: () => void, events: NetworkPathEvents | null = nativePathEvents()): () => void {
  if (!events) return () => undefined;
  let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
  const subscription = events.subscribe(() => {
    if (timer !== undefined) globalThis.clearTimeout(timer);
    timer = globalThis.setTimeout(() => {
      timer = undefined;
      onChange();
    }, NATIVE_NETWORK_SETTLE_MS);
  });
  return () => {
    if (timer !== undefined) globalThis.clearTimeout(timer);
    subscription.remove();
  };
}
