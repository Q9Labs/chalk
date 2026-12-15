// With continual gathering, WebRTC keeps gathering after the first answer. When a phone moves
// from Wi-Fi to cellular it gathers on the new network, checks the SFU from there and nominates
// the new pair once the old one dies. The SFU is ICE-lite and follows every nomination, so media
// moves without an SDP round trip or new ICE credentials. Both platforms read the policy: Android
// natively, iOS through the patch in patches/@cloudflare__react-native-webrtc.

/** Applies continual gathering to the configuration the shared SFU client builds. */
export function withContinualGathering<T extends object>(configuration: T): T & { readonly continualGatheringPolicy: "gather_continually" } {
  return { ...configuration, continualGatheringPolicy: "gather_continually" };
}

/**
 * How long after a settled path change the connection gets to roam on its own before the
 * client restarts ICE. It outlasts WebRTC's 2.5 s receiving timeout, so a path that is still
 * live at the end really is carrying packets, not just the last state before ICE noticed.
 */
export const NETWORK_HANDOFF_GRACE_MS = 3_000;
/** The least time between two network-driven ICE restarts, so a shaky radio cannot thrash them. */
export const NETWORK_RESTART_COOLDOWN_MS = 15_000;

type ObservedConnection = Pick<RTCPeerConnection, "connectionState" | "iceConnectionState">;
type WatchNetwork = (onChange: () => void) => () => void;

/**
 * Turns a path change into an ICE restart only when continual gathering did not already move the
 * call. Each change restarts the grace window, so a flapping radio waits for one quiet window.
 * A path that is still down after a restart is left to the client's disconnected and failed rungs,
 * which restart ICE on their own clock; this gate only skips restarts that would be redundant.
 */
export function gateNetworkRestarts(watch: WatchNetwork, connection: () => ObservedConnection | undefined, now: () => number = Date.now): WatchNetwork {
  let lastRestartAt = Number.NEGATIVE_INFINITY;
  return (onChange) => {
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
    const stopWatching = watch(() => {
      if (timer !== undefined) globalThis.clearTimeout(timer);
      timer = globalThis.setTimeout(() => {
        timer = undefined;
        const current = connection();
        if (current && roamed(current)) return;
        if (now() - lastRestartAt < NETWORK_RESTART_COOLDOWN_MS) return;
        lastRestartAt = now();
        onChange();
      }, NETWORK_HANDOFF_GRACE_MS);
    });
    return () => {
      if (timer !== undefined) globalThis.clearTimeout(timer);
      stopWatching();
    };
  };
}

function roamed(connection: ObservedConnection): boolean {
  return connection.connectionState === "connected" && (connection.iceConnectionState === "connected" || connection.iceConnectionState === "completed");
}
