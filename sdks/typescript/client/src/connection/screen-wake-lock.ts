// A phone or tablet that dims and locks hides the page, and a hidden page loses its media session. Every failed
// reconnect we have seen came from a hidden iPad or Android page, so a call keeps the screen on while it can.
import type { ConnectionState } from "./types";

type WakeLockSentinelLike = { readonly released: boolean; release(): Promise<void> };
export type ScreenWakeLockEnvironment = {
  readonly document: { readonly visibilityState: DocumentVisibilityState; addEventListener(type: "visibilitychange", listener: () => void): void; removeEventListener(type: "visibilitychange", listener: () => void): void };
  readonly wakeLock: { request(type: "screen"): Promise<WakeLockSentinelLike> };
};

const AWAKE_STATES: readonly ConnectionState[] = ["joining", "live", "reconnecting"];

/** Holds a screen wake lock until the returned release runs. The browser drops the lock whenever the page hides, so it is taken again on return. */
export function holdScreenAwake(environment: ScreenWakeLockEnvironment | null = browserScreenWakeLock()): () => void {
  if (!environment) return () => undefined;
  const { document, wakeLock } = environment;
  let sentinel: WakeLockSentinelLike | null = null;
  let requesting = false;
  let released = false;
  const held = () => sentinel !== null && !sentinel.released;
  const canRequest = () => !released && !requesting && document.visibilityState === "visible";
  const acquire = () => {
    if (!canRequest() || held()) return;
    requesting = true;
    wakeLock.request("screen").then(
      (next) => {
        requesting = false;
        if (released) void next.release().catch(() => undefined);
        else sentinel = next;
      },
      // A browser may refuse (battery saver, permissions policy). The call works without it; the screen may just sleep.
      () => {
        requesting = false;
      },
    );
  };
  document.addEventListener("visibilitychange", acquire);
  acquire();
  return () => {
    if (released) return;
    released = true;
    document.removeEventListener("visibilitychange", acquire);
    void sentinel?.release().catch(() => undefined);
    sentinel = null;
  };
}

/** Keeps the screen on from join until the call ends, following the lifecycle state. */
export function screenAwakeWhileInCall(hold: (() => () => void) | undefined): { readonly follow: (state: ConnectionState) => void; readonly dispose: () => void } {
  let release: (() => void) | null = null;
  const dispose = () => {
    release?.();
    release = null;
  };
  return {
    follow: (state) => {
      if (!AWAKE_STATES.includes(state)) dispose();
      else if (!release && hold) release = hold();
    },
    dispose,
  };
}

function browserScreenWakeLock(): ScreenWakeLockEnvironment | null {
  const wakeLock = globalThis.navigator?.wakeLock;
  const document = globalThis.document;
  return wakeLock && document ? { document, wakeLock } : null;
}
